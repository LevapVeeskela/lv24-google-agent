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
 * - starts a fresh Gemini chat per request so contexts never mix.
 *
 * Everything below the HTTP handlers is pure and exported for tests.
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GEMINI_APP_URL,
  askGemini,
  composerReadinessExpression,
  isComposerReady,
  openGemini
} from '../src/gemini.mjs';

export { GEMINI_APP_URL };

const PORT = Number(process.env.LV24_GATEWAY_PORT || 9778);
const MODEL = process.env.LV24_GATEWAY_MODEL || 'neon';
const TIMEOUT_MS = Number(process.env.LV24_GATEWAY_TIMEOUT_MS || 180000);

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
// Fresh chat per request
// ---------------------------------------------------------------------------

async function readComposerState(cdp) {
  const response = await cdp.call('Runtime.evaluate', {
    expression: composerReadinessExpression(),
    returnByValue: true
  });
  return response?.result?.value ?? null;
}

/**
 * Replay each request into a new chat: navigate to the bare app URL, then wait
 * briefly for the composer. Best effort — the caller logs and continues.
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

async function handleGenerate(body, { requestBytes = 0 } = {}) {
  const config = body?.generationConfig ?? {};
  const mime = String(config.responseMimeType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (mime === 'application/json') {
    return { kind: 'json', value: jsonForSchema(config.responseJsonSchema ?? config.responseSchema) };
  }

  const { prompt, stats } = planPrompt(body);
  if (!stats.totalTurns) throw new Error('No user prompt found in request');

  const toolNames = toolDeclarations(body).map((tool) => tool.name);
  const session = await getSession();
  const reset = await resetChat(session).catch((error) => ({ reset: false, reason: error.message }));
  if (!reset.reset) {
    console.error(`gateway chat reset failed: ${reset.reason ?? 'unknown'} (continuing in the current chat)`);
  }

  const result = await askGemini(prompt, {
    cdp: session.cdp,
    model: MODEL,
    glic: false,
    timeoutMs: TIMEOUT_MS
  });
  const parsed = parseModelAnswers(result.answer, toolNames);
  const callCount = parsed.calls?.length ?? 0;
  console.log(
    `gateway request bytes=${requestBytes} promptChars=${stats.promptChars}/${stats.maxChars} ` +
      `promptBytes=${Buffer.byteLength(prompt, 'utf8')} ` +
      `resultsTrimmed=${stats.resultsTrimmed} turnsDropped=${stats.turnsDropped} ` +
      `toolsShortened=${stats.toolsShortened} overBudget=${stats.overBudget} calls=${callCount} ` +
      `answerChars=${String(result.answer ?? '').length}`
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
    models: [
      {
        name: 'models/gemini-2.5-pro',
        displayName: 'LV24 Gemini Web',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens']
      }
    ]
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
        const result = await enqueue(() => handleGenerate(body, { requestBytes: bodyText.length }));
        sendApiResult(res, result, stream);
      } catch (error) {
        console.error(`gateway error: ${error.message}`);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: error.message, status: 'INTERNAL' } }));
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
