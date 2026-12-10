/**
 * Local OpenAI-free gateway that speaks the Gemini `generateContent` shape and
 * answers through the signed-in Gemini web app.
 *
 * The vendored Gemini CLI posts the full agentic state on every turn:
 * `systemInstruction`, the ordered `contents` transcript (text, functionCall,
 * functionResponse) and every `functionDeclarations` schema. This module keeps
 * that state faithful:
 *
 * - serializes one deterministic prompt (`<system>`, `<tools>`, `<transcript>`,
 *   output contract) with a char budget and fixed degradation order;
 * - parses 1..N tool calls from the model answer and emits them as several
 *   `functionCall` parts with unique ids in one candidate/SSE event, so the CLI
 *   scheduler batches them in parallel;
 * - answers JSON-schema classifier calls locally (never hits the web);
 * - reuses one Gemini chat per session/subagent conversation (LRU keyed by
 *   session id + agent identity), sending only appended transcript records when
 *   the stored chat URL is available, and falls back to a fresh chat otherwise.
 *
 * Everything below the HTTP handlers is pure and exported for tests.
 */
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  GEMINI_APP_URL,
  askGemini,
  composerReadinessExpression,
  isComposerReady,
  normalizeModel,
  openGemini
} from '../src/gemini.mjs';

export { GEMINI_APP_URL };

const PORT = Number(process.env.LV24_GATEWAY_PORT || 9778);
const DEFAULT_MODEL = 'neon';
const MODEL = process.env.LV24_GATEWAY_MODEL || DEFAULT_MODEL;
const TIMEOUT_MS = Number(process.env.LV24_GATEWAY_TIMEOUT_MS || 180000);
const SESSION_HEADER = 'x-lv24-session';
const DEFAULT_SESSION_ID = 'default';
export const CHAT_STORE_LIMIT = 50;
const HISTORY_TIMEOUT_MS = Number(process.env.LV24_GATEWAY_HISTORY_MS || 30000);
const HISTORY_POLL_MS = 200;
const HISTORY_RETRY_MS = 2000;
const NAVIGATION_TIMEOUT_MS = Number(process.env.LV24_GATEWAY_NAVIGATION_MS || 10000);
const GEMINI_ORIGIN = new URL(GEMINI_APP_URL).origin;

/** Model names advertised to the CLI; Carbon stays locked. */
export const MODEL_CHOICES = Object.freeze(['lv24-auto', 'lv24-hydrogen', 'lv24-neon', 'lv24-flash']);
const WEB_MODEL_KEYS = new Set(['auto', 'hydrogen', 'neon', 'flash']);

export const PROMPT_MAX_CHARS = 100000;

/** Request-time default: `LV24_GATEWAY_MAX_CHARS` (positive integer) else the constant. */
export function defaultPromptLimit() {
  const raw = process.env.LV24_GATEWAY_MAX_CHARS;
  if (raw === undefined || raw === '') return PROMPT_MAX_CHARS;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : PROMPT_MAX_CHARS;
}
const RESULT_CHAR_LIMIT = 2000;
const TOOL_DESCRIPTION_CHAR_LIMIT = 200;
const KEEP_TAIL_TURNS = 2;
const RESET_TIMEOUT_MS = Number(process.env.LV24_GATEWAY_RESET_MS || 4000);
const RESET_POLL_MS = 150;
const TRUNCATION_MARKER = '...[truncated]';
const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);
const JSON_SCHEMA_COMPLEXITY_SCORE = 25;
const JSON_SCHEMA_COMPLEXITY_REASONING = 'Routine request.';

let sessionPromise = null;
let queue = Promise.resolve();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getSession() {
  if (!sessionPromise) {
    sessionPromise = openGemini({ port: 9666, glic: false, keepOpen: true })
      .then((session) => {
        if (session.status !== 'ready') throw new Error(`Gemini session status: ${session.status}`);
        return session;
      })
      .catch((error) => {
        sessionPromise = null;
        throw error;
      });
  }
  return sessionPromise;
}

function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Conversation identity, chat store and continuation helpers
// ---------------------------------------------------------------------------

/** Session id from `X-LV24-Session`; comma-joined values keep the last one. */
export function sessionIdFromHeaders(headers) {
  const raw = headers?.[SESSION_HEADER] ?? headers?.['X-LV24-Session'];
  const text = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : '';
  const values = text
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length ? values[values.length - 1] : DEFAULT_SESSION_ID;
}

export function sha1Hex(value) {
  return createHash('sha1').update(String(value ?? ''), 'utf8').digest('hex');
}

/** First non-empty user text in the ordered transcript. */
export function firstUserText(contents) {
  const list = Array.isArray(contents) ? contents : [];
  for (const content of list) {
    const role = typeof content?.role === 'string' && content.role ? content.role.toLowerCase() : 'user';
    if (role !== 'user') continue;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      if (typeof part?.text === 'string' && part.text.trim()) return part.text;
    }
  }
  return '';
}

export const MAIN_SYSTEM_MARKER = 'You are Gemini CLI';

export function isMainAgent(body) {
  return systemText(body).includes(MAIN_SYSTEM_MARKER);
}

/** `sha1(system first 200 chars):sha1(first user text)` for a subagent. */
export function subagentConversationKey(body) {
  const system = systemText(body).slice(0, 200);
  return `${sha1Hex(system)}:${sha1Hex(firstUserText(body?.contents))}`;
}

/** `sessionId|main` or `sessionId|<subagentKey>`. */
export function conversationKey(body, sessionId = DEFAULT_SESSION_ID) {
  const session = String(sessionId ?? '').trim() || DEFAULT_SESSION_ID;
  return `${session}|${isMainAgent(body) ? 'main' : subagentConversationKey(body)}`;
}

/** Process-wide chat store: conversation key -> `{ url, records }`. */
export const chatStore = new Map();

export function chatStoreGet(store, key) {
  if (!store.has(key)) return null;
  const entry = store.get(key);
  store.delete(key);
  store.set(key, entry);
  return entry;
}

export function chatStoreSet(store, key, entry, limit = CHAT_STORE_LIMIT) {
  store.delete(key);
  store.set(key, entry);
  const cap = Number.isInteger(limit) && limit > 0 ? limit : CHAT_STORE_LIMIT;
  while (store.size > cap) {
    const oldest = store.keys().next().value;
    store.delete(oldest);
  }
  return entry;
}

/** Strict prefix extension by JSON identity; compression breaks it on purpose. */
export function isPrefixExtension(previous, next) {
  const prev = Array.isArray(previous) ? previous : [];
  const incoming = Array.isArray(next) ? next : [];
  if (!prev.length || incoming.length <= prev.length) return false;
  return JSON.stringify(prev) === JSON.stringify(incoming.slice(0, prev.length));
}

/** `https://gemini.google.com/app/<hex>` or null; query and hash are dropped. */
export function normalizeChatUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text, GEMINI_ORIGIN);
  } catch {
    return null;
  }
  if (parsed.origin !== GEMINI_ORIGIN) return null;
  const match = /^\/app\/([0-9a-f]+)$/i.exec(parsed.pathname);
  if (!match) return null;
  return `${GEMINI_ORIGIN}/app/${match[1].toLowerCase()}`;
}

/** First non-empty user text in the stored transcript (the real prompt). */
export function firstUserTextFromRecords(records) {
  const list = Array.isArray(records) ? records : [];
  for (const record of list) {
    if (record?.kind === 'text' && record?.role === 'user' && typeof record.text === 'string' && record.text.trim()) {
      return record.text;
    }
  }
  return '';
}

/** Number of rendered `user-query` nodes. */
export function userQueryCountExpression() {
  return "document.querySelectorAll('user-query').length";
}

/** Read the rendered user-query count; null when unreadable. */
export async function readUserQueryCount(cdp) {
  if (!cdp || typeof cdp.call !== 'function') return null;
  try {
    const response = await cdp.call('Runtime.evaluate', {
      expression: userQueryCountExpression(),
      returnByValue: true
    });
    const count = Number(response?.result?.value);
    return Number.isFinite(count) && count >= 0 ? Math.floor(count) : null;
  } catch {
    return null;
  }
}

/** Page-load probe: navigation is complete and the live pathname is known. */
export function navigationProbeExpression() {
  return "(() => ({ ready: document.readyState === 'complete', path: String(location.pathname || '') }))()";
}

/**
 * History probe: user-query count plus a selector-independent fallback (title
 * and the first, real user prompt in the rendered body).
 */
export function historyProbeExpression(firstUserText = '') {
  const needle = JSON.stringify(String(firstUserText ?? ''));
  return [
    '(() => {',
    "const title = String(document.title || '').trim();",
    `const needle = ${needle};`,
    "const body = String(document.body ? document.body.innerText : '');",
    'return {',
    `count: ${userQueryCountExpression()},`,
    'title,',
    'hasFirstUserText: needle ? body.includes(needle) : false',
    '};',
    '})()'
  ].join(' ');
}

export async function readLocationHref(cdp) {
  if (!cdp || typeof cdp.call !== 'function') return null;
  const response = await cdp.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
  const href = response?.result?.value;
  return typeof href === 'string' && href ? href : null;
}

/** Wait for `readyState === 'complete'` and the exact stored chat path. */
export async function waitForNavigation(
  cdp,
  expectedPath,
  { timeoutMs = NAVIGATION_TIMEOUT_MS, pollMs = HISTORY_POLL_MS } = {}
) {
  if (!cdp || typeof cdp.call !== 'function') return { ready: false, reason: 'no-cdp', path: '' };
  const started = Date.now();
  const deadline = started + Math.max(0, timeoutMs);
  let last = { ready: false, path: '' };
  do {
    try {
      const response = await cdp.call('Runtime.evaluate', {
        expression: navigationProbeExpression(),
        returnByValue: true
      });
      const value = response?.result?.value;
      if (value && typeof value === 'object') {
        last = { ready: Boolean(value.ready), path: String(value.path ?? '') };
      }
    } catch {
      last = { ready: false, path: '' };
    }
    if (last.ready) {
      if (last.path === expectedPath) return { ready: true, path: last.path, waitedMs: Date.now() - started };
      return { ready: false, reason: 'redirected', path: last.path, expectedPath };
    }
    if (Date.now() < deadline) await sleep(Math.max(1, pollMs));
  } while (Date.now() < deadline);
  return { ready: false, reason: 'navigation-timeout', path: last.path, expectedPath };
}

/**
 * Poll until the restored chat proves it fully rendered: the rendered
 * `user-query` count reaches the per-chat metadata, with the title + first
 * prompt fallback allowed only when a single turn is expected.
 */
export async function waitForHistoryRender(
  cdp,
  {
    timeoutMs = HISTORY_TIMEOUT_MS,
    pollMs = HISTORY_POLL_MS,
    firstUserText = '',
    minUserQueries = 1,
    renavigate = null,
    retryAfterMs = HISTORY_RETRY_MS
  } = {}
) {
  const minimum = Math.max(1, Math.floor(Number(minUserQueries) || 1));
  if (!cdp || typeof cdp.call !== 'function') {
    return { ready: false, reason: 'no-cdp', count: 0, expected: minimum };
  }
  const started = Date.now();
  const deadline = started + Math.max(0, timeoutMs);
  const probe = historyProbeExpression(firstUserText);
  let count = 0;
  let title = '';
  let hasFirstUserText = false;
  let retried = false;
  do {
    try {
      const response = await cdp.call('Runtime.evaluate', { expression: probe, returnByValue: true });
      const value = response?.result?.value;
      if (value && typeof value === 'object') {
        count = Number(value.count ?? 0) || 0;
        title = typeof value.title === 'string' ? value.title : '';
        hasFirstUserText = Boolean(value.hasFirstUserText);
      }
    } catch {
      count = 0;
      title = '';
      hasFirstUserText = false;
    }
    const fallback = minimum === 1 && title !== '' && hasFirstUserText;
    if (count >= minimum || fallback) {
      return { ready: true, count, expected: minimum, title, waitedMs: Date.now() - started };
    }
    if (!retried && renavigate && count === 0 && Date.now() - started >= retryAfterMs) {
      retried = true;
      try {
        await renavigate();
      } catch {}
    }
    if (Date.now() < deadline) await sleep(Math.max(1, pollMs));
  } while (Date.now() < deadline);
  return { ready: false, reason: 'history-not-ready', count, expected: minimum, title, retried };
}

/** Keep the stored chat URL when the app retargeted to another chat. */
export function resolveContinueUrl(storedUrl, captured) {
  if (captured && captured !== storedUrl) {
    return {
      url: storedUrl,
      warning: `chat URL changed from ${storedUrl} to ${captured}; keeping the stored chat`
    };
  }
  return { url: storedUrl, warning: null };
}

/** Never lower the stored expectation; null keeps it unchanged. */
export function mergeUserQueries(stored, measured) {
  const base = Math.max(1, Math.floor(Number(stored) || 1));
  if (measured === null || measured === undefined) return base;
  const value = Number(measured);
  return Number.isFinite(value) && value >= 0 ? Math.max(base, Math.floor(value)) : base;
}

/**
 * Store the post-answer chat state. A retargeted URL deletes the entry so the
 * next request opens a clean chat; a null count keeps the stored expectation.
 */
export function updateChatEntry(
  store,
  key,
  { mode = 'new', stored = null, captured = null, records = [], countAfter = null } = {}
) {
  if (mode === 'continue' && stored?.url) {
    const resolution = resolveContinueUrl(stored.url, captured);
    if (resolution.warning) {
      store.delete(key);
      return { stored: false, url: null, userQueries: null, warning: resolution.warning };
    }
    const userQueries = mergeUserQueries(stored.userQueries, countAfter);
    chatStoreSet(store, key, { url: resolution.url, records, userQueries });
    return { stored: true, url: resolution.url, userQueries, warning: null };
  }
  if (captured) {
    const userQueries = countAfter === null ? 1 : countAfter;
    chatStoreSet(store, key, { url: captured, records, userQueries });
    return { stored: true, url: captured, userQueries, warning: null };
  }
  return { stored: false, url: null, userQueries: null, warning: null };
}

/** Navigate to a stored chat, verify the path, then wait for its history. */
export async function openChat(session, url, options = {}) {
  const cdp = session?.cdp;
  if (!cdp || typeof cdp.call !== 'function') return { opened: false, reason: 'no-cdp' };
  const target = normalizeChatUrl(url);
  if (!target) return { opened: false, reason: 'bad-url' };
  const expectedPath = new URL(target).pathname;
  const navigate = async () => {
    await cdp.call('Page.navigate', { url: target });
    await cdp.call('Page.bringToFront').catch(() => {});
  };
  await navigate();
  const navigation = await waitForNavigation(cdp, expectedPath, {
    timeoutMs: options.navigationTimeoutMs ?? NAVIGATION_TIMEOUT_MS,
    pollMs: options.pollMs
  }).catch((error) => ({ ready: false, reason: error.message }));
  if (!navigation.ready) {
    return {
      opened: false,
      reason: navigation.reason ?? 'navigation-failed',
      path: navigation.path,
      count: 0,
      expected: 1
    };
  }
  const history = await waitForHistoryRender(cdp, { ...options, renavigate: navigate });
  return history.ready ? { opened: true, url: target, ...history } : { opened: false, ...history };
}

// ---------------------------------------------------------------------------
// Request serialization
// ---------------------------------------------------------------------------

function safeJson(value) {
  try {
    const text = JSON.stringify(value ?? {});
    return text === undefined ? 'null' : text;
  } catch {
    return '"[unserializable]"';
  }
}

function truncateText(text, limit) {
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return text;
  if (limit <= TRUNCATION_MARKER.length) return text.slice(0, limit);
  return text.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

/** Full `systemInstruction` text: a plain string or `{ parts: [{ text }] }`. */
export function systemText(body) {
  const instruction = body?.systemInstruction;
  if (!instruction) return '';
  if (typeof instruction === 'string') return instruction;
  const parts = Array.isArray(instruction) ? instruction : instruction.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => {
      if (typeof part === 'string') return part;
      return typeof part?.text === 'string' ? part.text : '';
    })
    .filter((text) => text !== '')
    .join('\n');
}

/** Every function declaration from every tool group, in request order. */
export function toolDeclarations(body) {
  const groups = Array.isArray(body?.tools) ? body.tools : [];
  return groups.flatMap((group) => {
    const declarations = Array.isArray(group?.functionDeclarations) ? group.functionDeclarations : [];
    return declarations
      .filter((declaration) => declaration && typeof declaration.name === 'string' && declaration.name)
      .map((declaration) => ({
        name: declaration.name,
        description: String(declaration.description ?? ''),
        schema: declaration.parametersJsonSchema ?? declaration.parameters ?? {}
      }));
  });
}

/**
 * Ordered transcript entries. Text is kept verbatim (no session-context or
 * length filtering); tool args and results are compact JSON.
 */
export function transcriptRecords(contents) {
  const records = [];
  const list = Array.isArray(contents) ? contents : [];
  for (const content of list) {
    const role = typeof content?.role === 'string' && content.role ? content.role.toLowerCase() : 'user';
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') {
        records.push({ role, kind: 'raw', payload: safeJson(part) });
        continue;
      }
      if (typeof part.text === 'string') {
        records.push({ role, kind: 'text', text: part.text });
        continue;
      }
      if (part.functionCall) {
        records.push({
          role,
          kind: 'call',
          name: String(part.functionCall.name ?? 'tool'),
          id: String(part.functionCall.id ?? ''),
          payload: safeJson(part.functionCall.args ?? {})
        });
        continue;
      }
      if (part.functionResponse) {
        records.push({
          role,
          kind: 'result',
          name: String(part.functionResponse.name ?? 'tool'),
          id: String(part.functionResponse.id ?? ''),
          payload: safeJson(part.functionResponse.response ?? {})
        });
        continue;
      }
      records.push({ role, kind: 'raw', payload: safeJson(part) });
    }
  }
  return records;
}

function formatRecord(record, { resultLimit } = {}) {
  const role = record.role ? record.role.toUpperCase() : 'USER';
  if (record.kind === 'text') return `${role}: ${record.text}`;
  if (record.kind === 'call') return `${role}: CALL ${record.name} ${record.id || '-'} ${record.payload}`;
  if (record.kind === 'result') {
    const payload = truncateText(record.payload, resultLimit);
    return `${role}: RESULT ${record.name} ${record.id || '-'} ${payload}`;
  }
  return `${role}: RAW ${record.payload}`;
}

function recordsToText(records, options = {}) {
  return records.map((record) => formatRecord(record, options)).join('\n');
}

/** Ordered lines with role, full text, full call args and full results. */
export function serializeTranscript(contents, options = {}) {
  return recordsToText(transcriptRecords(contents), options);
}

function formatTool(tool, { descriptionLimit } = {}) {
  const description = truncateText(tool.description || '(no description)', descriptionLimit);
  return `### ${tool.name}\n${description}\nparameters: ${safeJson(tool.schema)}`;
}

function toolsToText(tools, options = {}) {
  if (!tools.length) return '(no tools declared)';
  return tools.map((tool) => formatTool(tool, options)).join('\n');
}

/** Full name, full description and compact JSON schema per declaration. */
export function serializeTools(body, options = {}) {
  return toolsToText(toolDeclarations(body), options);
}

export const OUTPUT_CONTRACT = [
  '<output_contract>',
  'Reply with exactly one JSON object and no prose, fences or markdown, in one of two shapes:',
  '{"tool_calls":[{"name":"TOOL_NAME","args":{}}]}  - one or more tool calls; several array entries run in parallel',
  '{"final":"..."}  - the task is done; this text is shown to the user',
  'Use only tools declared above. Never invent tool results: after a CALL wait for the matching RESULT line.',
  'Prefer forward slashes in paths; inside JSON strings escape a backslash as \\\\ (for example C:\\\\path).',
  'If no tool is needed, answer with {"final":"..."}.',
  '</output_contract>'
].join('\n');

/**
 * Continuation prompt: only the appended records. The system prompt, tool
 * declarations and the earlier transcript already live in the stored chat.
 */
export function buildDeltaPrompt(records) {
  const transcript = recordsToText(Array.isArray(records) ? records : []);
  return [
    '<continue>',
    'The system prompt, the tool declarations and the whole transcript before this delta are already in this chat. Continue the same task from where it stopped.',
    `<transcript>\n${transcript || '(empty delta)'}\n</transcript>`,
    OUTPUT_CONTRACT
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// Model selection
// ---------------------------------------------------------------------------

export function stripModelPrefix(name) {
  return String(name ?? '')
    .trim()
    .replace(/^lv24-/i, '');
}

/** Model name from `.../models/<name>:generateContent`; null for the list route. */
export function requestedModelFromUrl(url) {
  const match = /\/models\/([^/:?#]+)/.exec(String(url ?? ''));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** `HIGH` | `LOW` | `MEDIUM` | null from `generationConfig.thinkingConfig`. */
export function thinkingLevelFromBody(body) {
  const raw = body?.generationConfig?.thinkingConfig?.thinkingLevel;
  if (raw === undefined || raw === null || raw === '') return null;
  return String(raw).trim().toUpperCase() || null;
}

export function thinkingLevelToModel(level) {
  const key = String(level ?? '').trim().toUpperCase();
  if (key === 'HIGH') return 'neon';
  if (key === 'LOW' || key === 'MEDIUM') return 'hydrogen';
  return null;
}

/** Legacy Gemini model names (no `lv24-` prefix) -> web alias, carbon or null. */
export function legacyModelMapping(name) {
  const text = String(name ?? '').trim().toLowerCase();
  if (!text) return null;
  if (text.includes('ultra') || text.includes('carbon')) return 'carbon';
  if (text.includes('flash-lite')) return 'flash';
  if (text.includes('flash')) return 'hydrogen';
  if (text.includes('pro')) return 'neon';
  if (text === 'auto') return 'auto';
  return null;
}

/**
 * Resolve the web model alias:
 * explicit request > `LV24_GATEWAY_MODEL` > thinkingLevel > `neon`.
 * `lv24-*` names stay strict; legacy Gemini names map, otherwise the configured
 * default is used with a warning instead of a 400.
 */
export function resolveModelSelection({ requested = null, thinkingLevel = null, envModel = '' } = {}) {
  const explicit = String(requested ?? '').trim();
  const envKey = normalizeModel(stripModelPrefix(envModel));
  const fallbackAlias = envKey && WEB_MODEL_KEYS.has(envKey) ? envKey : DEFAULT_MODEL;
  if (explicit) {
    if (/^lv24-/i.test(explicit)) {
      const key = normalizeModel(stripModelPrefix(explicit));
      if (key === 'carbon') return { error: 'carbon-locked', requested: explicit, choices: [...MODEL_CHOICES] };
      if (!key || !WEB_MODEL_KEYS.has(key)) {
        return { error: 'unknown-model', requested: explicit, choices: [...MODEL_CHOICES] };
      }
      return { alias: key, source: 'request' };
    }
    const legacy = legacyModelMapping(explicit);
    if (legacy === 'carbon') return { error: 'carbon-locked', requested: explicit, choices: [...MODEL_CHOICES] };
    if (legacy) return { alias: legacy, source: 'legacy' };
    return {
      alias: fallbackAlias,
      source: 'legacy-fallback',
      warning: `unknown legacy model "${explicit}"; using "${fallbackAlias}"`
    };
  }
  if (envKey && WEB_MODEL_KEYS.has(envKey)) return { alias: envKey, source: 'env' };
  const mapped = thinkingLevelToModel(thinkingLevel);
  if (mapped) return { alias: mapped, source: 'thinking' };
  return { alias: DEFAULT_MODEL, source: 'default' };
}

export class GatewayModelError extends Error {
  constructor(message, { choices = MODEL_CHOICES } = {}) {
    super(message);
    this.name = 'GatewayModelError';
    this.statusCode = 400;
    this.choices = [...choices];
  }
}

/** Turn a resolver result into `{ alias, source }` or throw a 400 error. */
export function modelSelectionOrThrow(selection) {
  if (!selection?.error) return selection;
  const choices = MODEL_CHOICES.join(', ');
  const message =
    selection.error === 'carbon-locked'
      ? `Model "${selection.requested}" is locked (Carbon needs a paid Google AI tier). Available: ${choices}.`
      : `Unknown model "${selection.requested}". Available: ${choices}.`;
  throw new GatewayModelError(message, { choices: MODEL_CHOICES });
}

/**
 * Build the prompt plus budget stats. The returned object lets the handler log
 * request bytes, prompt bytes and the degradation that was applied.
 */
export function planPrompt(body, { maxChars } = {}) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : defaultPromptLimit();
  const system = systemText(body);
  const systemBlock = `<system>\n${system || '(no system instruction)'}\n</system>`;
  const tools = toolDeclarations(body);
  const records = transcriptRecords(body.contents);
  const stats = {
    maxChars: limit,
    promptChars: 0,
    totalTurns: records.length,
    resultsTrimmed: 0,
    turnsDropped: 0,
    toolsShortened: 0,
    overBudget: false
  };

  const assemble = () => {
    const transcript = recordsToText(records);
    const toolBlock = toolsToText(tools);
    return [
      systemBlock,
      `<tools>\n${toolBlock}\n</tools>`,
      `<transcript>\n${transcript || '(empty transcript)'}\n</transcript>`,
      OUTPUT_CONTRACT
    ].join('\n\n');
  };

  let prompt = assemble();
  if (prompt.length <= limit) {
    stats.promptChars = prompt.length;
    return { prompt, stats };
  }

  // The system block is never cut, even when it alone exceeds the budget.
  if (systemBlock.length >= limit) {
    stats.promptChars = prompt.length;
    stats.overBudget = true;
    return { prompt, stats };
  }

  // 1. Oldest RESULT payloads down to 2000 chars.
  for (const record of records) {
    if (prompt.length <= limit) break;
    if (record.kind !== 'result') continue;
    const trimmed = truncateText(record.payload, RESULT_CHAR_LIMIT);
    if (trimmed === record.payload) continue;
    record.payload = trimmed;
    stats.resultsTrimmed += 1;
    prompt = assemble();
  }

  // 2. Oldest turns, keeping the tail so the current request survives.
  while (prompt.length > limit && records.length > KEEP_TAIL_TURNS) {
    records.shift();
    stats.turnsDropped += 1;
    prompt = assemble();
  }

  // 3. Tool descriptions down to 200 chars.
  for (const tool of tools) {
    if (prompt.length <= limit) break;
    const trimmed = truncateText(tool.description, TOOL_DESCRIPTION_CHAR_LIMIT);
    if (trimmed === tool.description) continue;
    tool.description = trimmed;
    stats.toolsShortened += 1;
    prompt = assemble();
  }

  stats.promptChars = prompt.length;
  stats.overBudget = prompt.length > limit;
  return { prompt, stats };
}

export function buildPrompt(body, options = {}) {
  return planPrompt(body, options).prompt;
}

// ---------------------------------------------------------------------------
// Answer parsing
// ---------------------------------------------------------------------------

function coerceArgs(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function scanJsonEnd(text, start) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      stack.push('}');
    } else if (char === '[') {
      stack.push(']');
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/**
 * Deterministic repair for a model-emitted JSON slice that is almost valid:
 * inside string literals escape a lone backslash (Windows paths) and raw control
 * characters. Valid escapes and everything outside strings are untouched.
 */
export function repairJson(text) {
  const source = String(text ?? '');
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (!inString) {
      out += char;
      if (char === '"') inString = true;
      continue;
    }
    if (char === '"') {
      out += char;
      inString = false;
      continue;
    }
    if (char === '\\') {
      const next = source[i + 1];
      if (next !== undefined && VALID_JSON_ESCAPES.has(next)) {
        out += char + next;
        i += 1;
      } else {
        out += '\\\\';
      }
      continue;
    }
    const code = char.charCodeAt(0);
    if (code < 0x20) {
      if (char === '\n') out += '\\n';
      else if (char === '\r') out += '\\r';
      else if (char === '\t') out += '\\t';
      else out += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    out += char;
  }
  return out;
}

/** Extract every top-level JSON object/array embedded in text or fences. */
export function extractJsonValues(text) {
  const source = String(text ?? '');
  const values = [];
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char !== '{' && char !== '[') continue;
    const end = scanJsonEnd(source, i);
    if (end === -1) continue;
    const slice = source.slice(i, end + 1);
    let parsed;
    try {
      parsed = JSON.parse(slice);
    } catch {
      try {
        parsed = JSON.parse(repairJson(slice));
      } catch {
        // Genuinely malformed JSON: leave it as plain text.
      }
    }
    if (parsed !== undefined) {
      values.push(parsed);
      i = end;
    }
  }
  return values;
}

function collectCall(entry, calls) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const name =
    typeof entry.name === 'string' ? entry.name.trim() : typeof entry.tool === 'string' ? entry.tool.trim() : '';
  if (!name) return false;
  const hasArgs = 'args' in entry || 'arguments' in entry;
  if (!hasArgs && typeof entry.tool !== 'string') return false;
  calls.push({ name, args: coerceArgs(entry.args ?? entry.arguments) });
  return true;
}

function collectValue(value, calls, finals) {
  if (Array.isArray(value)) {
    for (const item of value) collectValue(item, calls, finals);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const callList = Array.isArray(value.tool_calls)
    ? value.tool_calls
    : Array.isArray(value.calls)
      ? value.calls
      : null;
  if (callList) {
    for (const item of callList) collectCall(item, calls);
  }
  if (typeof value.tool === 'string') {
    calls.push({ name: value.tool.trim(), args: coerceArgs(value.args ?? value.arguments) });
  } else if (!callList) {
    collectCall(value, calls);
  }
  if (typeof value.final === 'string') finals.push(value.final);
}

/**
 * Parse a model answer into `{ calls }` or `{ text }`.
 *
 * Accepted shapes: `{"tool_calls":[...]}`, legacy `{"tool":...,"args":...}`,
 * `{"final":"..."}`, fenced JSON, a bare JSON array, JSONL and several
 * brace-balanced objects. A call with an undeclared name, malformed JSON or an
 * unrelated JSON literal falls back to plain text.
 */
export function parseModelAnswers(answer, toolNames) {
  const raw = String(answer ?? '').trim();
  if (!raw) return { text: '' };
  const calls = [];
  const finals = [];
  for (const value of extractJsonValues(raw)) collectValue(value, calls, finals);
  if (calls.length) {
    const known =
      toolNames instanceof Set ? toolNames : Array.isArray(toolNames) ? new Set(toolNames) : null;
    if (known && calls.some((call) => !known.has(call.name))) return { text: raw };
    return { calls: calls.map((call) => ({ name: call.name, args: call.args })) };
  }
  if (finals.length) return { text: finals[finals.length - 1] };
  return { text: raw };
}

// ---------------------------------------------------------------------------
// Local JSON-schema classifier
// ---------------------------------------------------------------------------

function objectForSchema(schema, depth) {
  const properties = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const names = new Set([...Object.keys(properties), ...required]);
  const value = {};
  for (const name of names) {
    if (name === 'complexity_score') {
      value[name] = JSON_SCHEMA_COMPLEXITY_SCORE;
      continue;
    }
    if (name === 'complexity_reasoning') {
      value[name] = JSON_SCHEMA_COMPLEXITY_REASONING;
      continue;
    }
    const child = properties[name];
    if (!child) {
      value[name] = null;
      continue;
    }
    value[name] = jsonForSchema(child, depth + 1);
  }
  return value;
}

function numberForSchema(schema) {
  const maximum = typeof schema.maximum === 'number' ? schema.maximum : null;
  if (typeof schema.exclusiveMinimum === 'number') {
    const value = schema.exclusiveMinimum + 1;
    return maximum !== null && value > maximum ? maximum : value;
  }
  if (typeof schema.minimum === 'number') {
    return maximum !== null && schema.minimum > maximum ? maximum : schema.minimum;
  }
  if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) return schema.multipleOf;
  if (maximum !== null && maximum < 0) return maximum;
  return 0;
}

function stringForSchema(schema) {
  if (Array.isArray(schema.examples) && typeof schema.examples[0] === 'string') return schema.examples[0];
  if (schema.format === 'date-time') return new Date(0).toISOString();
  if (schema.format === 'date') return '1970-01-01';
  const minLength = Number.isInteger(schema.minLength) ? schema.minLength : 0;
  if (minLength > 0) return 'x'.repeat(Math.min(minLength, 64));
  return '';
}

/** Deterministic JSON value for a schema: types, required, enums, defaults. */
export function jsonForSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 12) return {};
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) return jsonForSchema(schema.anyOf[0], depth + 1);
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) return jsonForSchema(schema.oneOf[0], depth + 1);

  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const normalized = types.map((entry) => String(entry).toLowerCase());
  const type =
    normalized.find((entry) => entry !== 'null') ??
    normalized[0] ??
    (schema.properties ? 'object' : schema.items ? 'array' : 'object');

  switch (type) {
    case 'object':
      return objectForSchema(schema, depth);
    case 'array': {
      const minItems = Number.isInteger(schema.minItems) ? schema.minItems : 1;
      const count = schema.items ? Math.min(Math.max(minItems, 1), 5) : 0;
      return schema.items ? Array.from({ length: count }, () => jsonForSchema(schema.items, depth + 1)) : [];
    }
    case 'string':
      return stringForSchema(schema);
    case 'integer':
    case 'number':
      return numberForSchema(schema);
    case 'boolean':
      return typeof schema.default === 'boolean' ? schema.default : false;
    case 'null':
      return null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Gemini API response
// ---------------------------------------------------------------------------

function baseResponse(parts) {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    modelVersion: 'lv24-gemini-web'
  };
}

export function functionCallParts(calls) {
  return calls.map((call, index) => ({
    functionCall: { id: `call_${index}`, name: call.name, args: call.args ?? {} }
  }));
}

/** One candidate: N functionCall parts or a text part. */
export function buildApiResponse(result) {
  if (result?.kind === 'json') return baseResponse([{ text: JSON.stringify(result.value) }]);
  if (result?.kind === 'calls') return baseResponse(functionCallParts(result.calls));
  return baseResponse([{ text: String(result?.text ?? '') }]);
}

/** One SSE event per turn so the CLI scheduler batches all calls together. */
export function formatSse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

// ---------------------------------------------------------------------------
// Chat lifecycle
// ---------------------------------------------------------------------------

async function readComposerState(cdp) {
  const response = await cdp.call('Runtime.evaluate', {
    expression: composerReadinessExpression(),
    returnByValue: true
  });
  return response?.result?.value ?? null;
}

/**
 * Open a fresh chat: navigate to the bare app URL, then wait briefly for the
 * composer. Best effort — the caller logs and continues.
 */
export async function resetChat(session, { timeoutMs = RESET_TIMEOUT_MS, pollMs = RESET_POLL_MS } = {}) {
  const cdp = session?.cdp;
  if (!cdp || typeof cdp.call !== 'function') return { reset: false, reason: 'no-cdp' };
  const started = Date.now();
  await cdp.call('Page.navigate', { url: GEMINI_APP_URL });
  await cdp.call('Page.bringToFront').catch(() => {});
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await readComposerState(cdp);
    } catch {
      last = null;
    }
    if (isComposerReady(last)) return { reset: true, waitedMs: Date.now() - started };
    await sleep(Math.max(1, pollMs));
  }
  return { reset: false, reason: 'composer-not-ready', state: last };
}

/** First eight hex chars of the conversation key, for logs. */
function shortKeyLabel(key) {
  return sha1Hex(key).slice(0, 8);
}

async function captureChatUrl(session, result) {
  const direct = normalizeChatUrl(result?.url);
  if (direct) return direct;
  try {
    return normalizeChatUrl(await readLocationHref(session?.cdp));
  } catch {
    return null;
  }
}

async function handleGenerate(
  body,
  { requestBytes = 0, sessionId = DEFAULT_SESSION_ID, requestedModel = null } = {}
) {
  const config = body?.generationConfig ?? {};
  const mime = String(config.responseMimeType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (mime === 'application/json') {
    return { kind: 'json', value: jsonForSchema(config.responseJsonSchema ?? config.responseSchema) };
  }

  const selection = modelSelectionOrThrow(
    resolveModelSelection({
      requested: requestedModel,
      thinkingLevel: thinkingLevelFromBody(body),
      envModel: process.env.LV24_GATEWAY_MODEL || ''
    })
  );
  if (selection.warning) console.error(`gateway model fallback: ${selection.warning}`);

  const records = transcriptRecords(body.contents);
  if (!records.length) throw new Error('No user prompt found in request');

  const key = conversationKey(body, sessionId);
  const stored = chatStoreGet(chatStore, key);
  const toolNames = toolDeclarations(body).map((tool) => tool.name);
  const session = await getSession();

  let mode = 'new';
  let prompt = null;
  let stats = null;

  if (stored?.url && isPrefixExtension(stored.records, records)) {
    const storedUserQueries = Math.max(1, Math.floor(Number(stored.userQueries) || 1));
    const opened = await openChat(session, stored.url, {
      firstUserText: firstUserTextFromRecords(stored.records),
      minUserQueries: storedUserQueries
    }).catch((error) => ({
      opened: false,
      reason: error.message,
      count: 0,
      expected: storedUserQueries
    }));
    if (opened.opened) {
      mode = 'continue';
      prompt = buildDeltaPrompt(records.slice(stored.records.length));
    } else {
      console.error(
        `gateway chat continue failed: ${opened.reason ?? 'unknown'} ` +
          `count=${opened.count ?? 0}/${opened.expected ?? storedUserQueries} (falling back to a new chat)`
      );
    }
  }

  if (mode === 'new') {
    chatStore.delete(key);
    const planned = planPrompt(body);
    prompt = planned.prompt;
    stats = planned.stats;
    const reset = await resetChat(session).catch((error) => ({ reset: false, reason: error.message }));
    if (!reset.reset) {
      console.error(`gateway chat reset failed: ${reset.reason ?? 'unknown'} (continuing in the current chat)`);
    }
  }

  const result = await askGemini(prompt, {
    cdp: session.cdp,
    model: selection.alias,
    glic: false,
    timeoutMs: TIMEOUT_MS
  });

  const captured = await captureChatUrl(session, result);
  const countAfter = await readUserQueryCount(session.cdp);
  const update = updateChatEntry(chatStore, key, { mode, stored, captured, records, countAfter });
  if (update.warning) console.error(`gateway chat URL mismatch: ${update.warning}`);
  const entryUrl = update.url;
  const userQueries = update.userQueries ?? 1;

  const parsed = parseModelAnswers(result.answer, toolNames);
  const callCount = parsed.calls?.length ?? 0;
  console.log(
    `gateway chat=${mode} key=${shortKeyLabel(key)} url=${entryUrl ?? '-'} userQueries=${entryUrl ? userQueries : '-'} ` +
      `model=${selection.alias} ` +
      `modelSource=${selection.source} bytes=${requestBytes} promptChars=${prompt.length} ` +
      `resultsTrimmed=${stats?.resultsTrimmed ?? 0} turnsDropped=${stats?.turnsDropped ?? 0} ` +
      `toolsShortened=${stats?.toolsShortened ?? 0} overBudget=${Boolean(stats?.overBudget)} ` +
      `calls=${callCount} answerChars=${String(result.answer ?? '').length}`
  );
  return parsed.calls ? { kind: 'calls', calls: parsed.calls } : { kind: 'text', text: parsed.text };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

/** Static model catalogue; `servedModel` lets a launcher verify the live gateway. */
export function modelsPayload(model = MODEL) {
  return {
    servedModel: model,
    models: MODEL_CHOICES.map((name) => ({
      name: `models/${name}`,
      displayName: 'LV24 Gemini Web',
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens']
    }))
  };
}

function sendApiResult(res, result, stream) {
  const payload = buildApiResponse(result);
  if (stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    });
    res.end(formatSse(payload));
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

export function createGatewayServer() {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const url = req.url || '/';
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = bodyText ? JSON.parse(bodyText) : {};
      } catch {}
      console.log(`${req.method} ${url} bytes=${bodyText.length}`);

      if (req.method === 'GET' && /\/models(\?|$)/.test(url)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(modelsPayload()));
        return;
      }
      if (/countTokens/i.test(url)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ totalTokens: Math.ceil(bodyText.length / 4) }));
        return;
      }

      const stream = /streamGenerateContent/i.test(url);
      try {
        const result = await enqueue(() =>
          handleGenerate(body, {
            requestBytes: bodyText.length,
            sessionId: sessionIdFromHeaders(req.headers),
            requestedModel: requestedModelFromUrl(url)
          })
        );
        sendApiResult(res, result, stream);
      } catch (error) {
        const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        console.error(`gateway error: ${error.message}`);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: status,
              message: error.message,
              status: status === 400 ? 'INVALID_ARGUMENT' : 'INTERNAL',
              ...(Array.isArray(error?.choices) ? { choices: error.choices } : {})
            }
          })
        );
      }
    });
  });
}

export function startServer({ port = PORT, host = '127.0.0.1' } = {}) {
  const server = createGatewayServer();
  server.on('error', (error) => {
    console.error(`gateway listen error: ${error.code ?? error.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`lv24-gemini gateway listening on http://${host}:${port} model=${MODEL}`);
  });
  return server;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  try {
    return normalize(entry) === normalize(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

const directServer = isDirectRun() ? startServer() : null;

if (directServer) {
  const shutdown = async () => {
    directServer.close();
    try {
      const session = await sessionPromise;
      await session?.close?.();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
