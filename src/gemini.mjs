/**
 * Gemini web app backend over CDP (`https://gemini.google.com/app`).
 *
 * This is the Glic guest app: the side panel in Chrome loads the same web app,
 * so the model picker and the reasoning switch belong to Gemini, not to Chrome.
 * The module drives the real UI in a dedicated Chrome profile; it never reads,
 * exports or stores cookies and never touches the HTTP AI Mode flow.
 *
 * Model picker DOM (captured 2026-12-10, Chrome 158, RU UI):
 *   button[data-test-id="bard-mode-menu-button"]     model button, aria-label
 *   gem-menu-item[role="menuitemradio"]              model rows
 *     aria-checked / aria-disabled / data-mode-id / mat-icon[data-mat-icon-name="lock"]
 *   gem-menu-item[role="menuitem"]                   "Войти" sign-in row (not a model)
 *   [role="switch"]                                  reasoning switch inside the menu
 *
 * Anonymous profiles see all rows but only Auto is enabled; the rest are
 * aria-disabled with a lock icon. Reasoning is absent until the account is
 * entitled, so setReasoning() fails loudly instead of guessing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parse } from 'node-html-parser';
import { CdpClient, createTarget, waitForHttp } from './cdp.mjs';
import { redactUrl } from './http.mjs';

export const GEMINI_APP_URL = 'https://gemini.google.com/app';
export const DEFAULT_GEMINI_PORT = 9666;
export const DEFAULT_GEMINI_PROFILE_DIR = '.gagent/gemini-profile';
export const DEFAULT_GEMINI_GLIC = false;
export const STABLE_ANSWER_MS = 1500;

const GEMINI_HOST = 'gemini.google.com';
const DEFAULT_WINDOW_SIZE = '1280,960';
const MODEL_BUTTON_SELECTOR = '[data-test-id="bard-mode-menu-button"]';
const TEXTBOX_SELECTOR =
  'div[role="textbox"][aria-label*="Gemini"], div[role="textbox"][contenteditable="true"], .ql-editor[contenteditable="true"]';

/** Exact send controls first; broad matches only as a last resort. */
export const SEND_BUTTON_SELECTORS = Object.freeze([
  'button[data-test-id="send-button"]',
  'button[aria-label="Отправить сообщение"]',
  'button[aria-label="Send message"]',
  'button[aria-label="Отправить"]',
  'button[aria-label="Send"]',
  '[data-test-id="send-button"]',
  'button.send-button',
  'button[data-test-id*="send"]'
]);

const REUSE_TIMEOUT_MS = 1200;
const STARTUP_TIMEOUT_MS = 20000;
const CONNECT_TIMEOUT_MS = 5000;
const EVALUATE_TIMEOUT_MS = 8000;
const PAGE_TIMEOUT_MS = 30000;
const MENU_TIMEOUT_MS = 4000;
const MENU_CLOSE_TIMEOUT_MS = 800;
const VERIFY_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 500;
const SUBMIT_TIMEOUT_MS = 8000;
const CLOSE_TIMEOUT_MS = 5000;

const DEFAULT_CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];

// Glic side-panel opt-in headers. Internal only: never log or return values.
const DEFAULT_GLIC_CHROME_VERSION = '158.0.8127.108';
const GLIC_VIEWPORT = Object.freeze({ width: 420, height: 900 });

function glicHeaders(version) {
  const match = String(version?.Browser ?? '').match(/Chrome\/([\d.]+)/);
  return {
    'X-Glic': '1',
    'X-Glic-Chrome-Version': match ? match[1] : DEFAULT_GLIC_CHROME_VERSION,
    'X-Glic-Chrome-Channel': 'stable'
  };
}

/**
 * Account/login wall markers. These are deliberately narrow: the anonymous
 * Gemini home page says "Чтобы сохранить историю, войдите в аккаунт", which must
 * not be treated as a blocking login wall.
 */
const LOGIN_TEXT_MARKERS = [
  'войдите, чтобы продолжить',
  'войдите в аккаунт, чтобы продолжить',
  'войдите в аккаунт, чтобы начать',
  'войдите в аккаунт, чтобы использовать',
  'войдите, чтобы начать чат',
  'sign in to continue',
  'sign in to start',
  'sign in to use gemini',
  'sign in to keep'
];

const CONSENT_TEXT_MARKERS = ['прежде чем перейти', 'before you continue'];

/** App-level Glic chat failure cards; these mean the Glic webview channel is absent. */
const GLIC_CHAT_FAILURE_MARKERS = [
  'не удалось подключиться к gemini',
  "couldn't connect to gemini",
  'could not connect to gemini',
  'failed to connect to gemini',
  'gemini обновляется',
  'gemini is updating'
];

/** Text markers of the reasoning row in the model menu. */
export const REASONING_MARKERS = Object.freeze([
  'расширенные способности к размышлениям',
  'расширенные возможности для размышлений',
  'расширенное мышление',
  'продвинутое мышление',
  'extended thinking',
  'extended reasoning'
]);

/** Glic reasoning section header; the level radios live under this row. */
export const REASONING_SECTION_MARKERS = Object.freeze([
  'уровень рассуждений',
  'уровень размышлений',
  'reasoning level',
  'thinking level',
  'reasoning effort'
]);

/** Canonical reasoning levels and their RU/EN labels used by the Glic menu. */
export const REASONING_LEVELS = Object.freeze(['low', 'medium', 'high']);

export const REASONING_LEVEL_ALIASES = Object.freeze({
  low: Object.freeze(['low', 'low effort', 'minimal', 'низкий', 'низкая', 'низкое']),
  medium: Object.freeze(['medium', 'medium effort', 'balanced', 'средний', 'средняя', 'среднее']),
  high: Object.freeze(['high', 'high effort', 'deep', 'высокий', 'высокая', 'высокое'])
});

/** Canonical model keys -> accepted aliases (labels, model names, EN/RU UI). */
export const MODEL_ALIASES = Object.freeze({
  auto: Object.freeze([
    'auto',
    'automatic',
    'авто',
    'автоматически',
    'автоматический режим',
    'режим авто'
  ]),
  flash: Object.freeze([
    'flash',
    'flash-lite',
    'flash lite',
    '3.5-flash',
    '3.5 flash',
    '3.5-flash-lite',
    '3.5 flash-lite',
    'быстрые ответы',
    'fast answers',
    'fast'
  ]),
  hydrogen: Object.freeze([
    'hydrogen',
    '4-hydrogen',
    '4 hydrogen',
    '4hydrogen',
    'повседневные дела',
    'everyday tasks'
  ]),
  neon: Object.freeze([
    'neon',
    '4-neon',
    '4 neon',
    '4neon',
    'глубокий анализ',
    'deep analysis',
    'deep think'
  ]),
  carbon: Object.freeze([
    'carbon',
    '4-carbon',
    '4 carbon',
    '4carbon',
    'код и сложные задачи',
    'coding and complex tasks',
    'code and complex tasks'
  ])
});

/** Canonical model key -> display name used when the UI text is unavailable. */
export const MODEL_DISPLAY = Object.freeze({
  auto: 'Auto',
  flash: '3.5 Flash-Lite',
  hydrogen: '4 Hydrogen',
  neon: '4 Neon',
  carbon: '4 Carbon'
});

const MODEL_KEY_ORDER = Object.freeze(['auto', 'flash', 'hydrogen', 'neon', 'carbon']);

const MODEL_PATTERNS = Object.freeze([
  {
    key: 'flash',
    pattern:
      /(?<![\p{L}\p{N}])(?:3[.,]5\s*[-\u2011\u2013\u2014]?\s*)?flash(?:\s*[-\u2011\u2013\u2014]?\s*lite)?(?![\p{L}\p{N}])/iu
  },
  { key: 'hydrogen', pattern: /(?<![\p{L}\p{N}])4\s*[-\u2011\u2013\u2014]?\s*hydrogen(?![\p{L}\p{N}])/iu },
  { key: 'neon', pattern: /(?<![\p{L}\p{N}])4\s*[-\u2011\u2013\u2014]?\s*neon(?![\p{L}\p{N}])/iu },
  { key: 'carbon', pattern: /(?<![\p{L}\p{N}])4\s*[-\u2011\u2013\u2014]?\s*carbon(?![\p{L}\p{N}])/iu },
  {
    key: 'auto',
    pattern: /(?<![\p{L}\p{N}])(?:auto|авто)(?![\p{L}\p{N}])/iu
  }
]);

const BADGE_WORDS = [
  'новинка',
  'new',
  'новое',
  'обновление',
  'обновлено',
  'бета',
  'beta',
  'preview',
  'пробный доступ',
  'ранний доступ',
  'early access'
];

const BADGE_PATTERN = new RegExp(
  `(?:^|[\\s·•\\u2011\\u2013\\u2014-]+)(?:${BADGE_WORDS.join('|')})\\s*$`,
  'iu'
);

const RESPONSE_SELECTORS = Object.freeze([
  'model-response',
  'message-content',
  '[data-test-id="model-response"]',
  '[data-test-id*="model-response"]',
  '.model-response-text',
  '.response-container-content',
  '.presented-response-container',
  'markdown-main-panel'
]);

const FOOTER_MARKERS = Object.freeze([
  'gemini может ошибаться',
  'gemini может делать ошибки',
  'gemini can make mistakes',
  'gemini может ошибаться, поэтому',
  'в ответах искусственного интеллекта могут быть ошибки',
  'in answers generated by ai, mistakes may occur',
  'ai can make mistakes'
]);

/** Per-code-block UI label; removed as a line, never used as a cut point. */
const CODE_LABEL_PATTERN = /^(?:use code with caution\.?|используйте код с осторожностью\.?)$/iu;

const UI_TAIL_LABELS = new Set(
  [
    'показать больше',
    'показать все',
    'свернуть',
    'скопировать',
    'поделиться',
    'прослушать',
    'хороший ответ',
    'плохой ответ',
    'ещё',
    'еще',
    'об этом ответе',
    'изменить',
    'повторить',
    'обновить',
    'show more',
    'show all',
    'collapse',
    'copy',
    'share',
    'listen',
    'good answer',
    'bad answer',
    'more',
    'about this answer',
    'edit',
    'regenerate',
    'retry'
  ].map((label) => normalizeLabelText(label))
);

const PAGE_HELPERS = `
  const isVisible = (el) => Boolean(el && el.getClientRects && el.getClientRects().length > 0);
  const collapse = (value) => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function collapseText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLabelText(value) {
  return collapseText(value)
    .toLowerCase()
    .replace(/[.!?…:;,+]+$/u, '')
    .trim();
}

function foldKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

function compactKey(value) {
  return foldKey(value).replace(/-/g, '');
}

function cleanEdge(value) {
  return collapseText(value)
    .replace(/^[\s·•\u2011\u2013\u2014\-:|]+/u, '')
    .replace(/[\s·•\u2011\u2013\u2014\-:|]+$/u, '')
    .trim();
}

function stripBadges(value) {
  let result = collapseText(value);
  let previous;
  do {
    previous = result;
    result = result.replace(BADGE_PATTERN, '').trim();
  } while (result !== previous);
  return result;
}

function titleCaseModel(value) {
  return collapseText(value).replace(/(^|[\s-])(\p{L})/gu, (match, separator, letter) => {
    return `${separator}${letter.toUpperCase()}`;
  });
}

function detectModelToken(value) {
  const text = collapseText(value);
  if (!text) return null;
  for (const { key, pattern } of MODEL_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      return {
        key,
        start: match.index,
        end: match.index + match[0].length,
        text: match[0]
      };
    }
  }
  return null;
}

function findLabelAlias(value) {
  const text = collapseText(value).toLowerCase();
  if (!text) return null;
  let best = null;
  for (const key of MODEL_KEY_ORDER) {
    for (const alias of MODEL_ALIASES[key]) {
      const needle = collapseText(alias).toLowerCase();
      if (!needle) continue;
      let index = text.indexOf(needle);
      while (index >= 0) {
        const before = text[index - 1] ?? '';
        const after = text[index + needle.length] ?? '';
        if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) {
          if (!best || index < best.index || (index === best.index && needle.length > best.length)) {
            best = { key, index, length: needle.length };
          }
          break;
        }
        index = text.indexOf(needle, index + 1);
      }
    }
  }
  return best;
}

/**
 * Normalize a CLI model value (alias, label, model name, mixed case/spacing)
 * to the canonical key: auto | flash | hydrogen | neon | carbon.
 * Returns null for an unknown or empty value; callers turn that into a typed
 * GeminiModelUnavailableError with the available choices.
 */
export function normalizeModel(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const key = foldKey(raw);
  const compact = compactKey(raw);
  for (const canonical of MODEL_KEY_ORDER) {
    const aliases = [canonical, ...MODEL_ALIASES[canonical]];
    for (const alias of aliases) {
      if (key === foldKey(alias) || compact === compactKey(alias)) return canonical;
    }
  }
  const token = detectModelToken(raw);
  if (token) return token.key;
  const alias = findLabelAlias(raw);
  return alias ? alias.key : null;
}

/** Best-effort model key found anywhere in free text (menu row, button aria). */
export function modelKeyFromText(value) {
  const token = detectModelToken(value);
  if (token) return token.key;
  const alias = findLabelAlias(value);
  return alias ? alias.key : null;
}

/**
 * Parse one model menu row into label / model / description.
 * Live examples:
 *   "Авто Адаптируется к вашим потребностям"
 *   "Повседневные дела 4 Hydrogen"
 *   "Глубокий анализ 4 Neon Новинка"
 *   "Код и сложные задачи 4 Carbon"
 */
export function modelItemFromText(value) {
  const text = collapseText(value);
  if (!text) return { label: '', model: null, description: '', key: null };

  const token = detectModelToken(text);
  if (token) {
    const before = stripBadges(cleanEdge(text.slice(0, token.start)));
    const after = stripBadges(cleanEdge(text.slice(token.end)));
    const label = before || titleCaseModel(token.text);
    const model =
      token.key === 'flash' ? titleCaseModel(token.text) : MODEL_DISPLAY[token.key] ?? titleCaseModel(token.text);
    return { label, model, description: after, key: token.key };
  }

  const alias = findLabelAlias(text);
  if (alias) {
    return {
      label: stripBadges(text),
      model: MODEL_DISPLAY[alias.key] ?? null,
      description: '',
      key: alias.key
    };
  }

  return { label: stripBadges(text), model: null, description: '', key: null };
}

/** Direct Gemini web app URL used by the CLI. */
export function buildGeminiUrl(lang = 'ru') {
  const code = String(lang ?? '').trim() || 'ru';
  return `${GEMINI_APP_URL}?hl=${encodeURIComponent(code)}`;
}

/** Redact Gemini URLs before they reach logs or typed error details. */
export function redactGeminiUrl(value) {
  return redactUrl(value);
}

/** True when the page text is the Glic app's "cannot connect" card. */
export function isGlicUnavailableText(value) {
  const text = collapseText(value).toLowerCase();
  if (!text) return false;
  return GLIC_CHAT_FAILURE_MARKERS.some((marker) => text.includes(marker));
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

const SENSITIVE_DETAIL_KEY = /prompt|answer|cookie|token|password|secret|authorization/i;
const SENSITIVE_DETAIL_NAME = /^(?:body|bodytext|html|title|text|content)$/i;

function sanitizeDetails(details = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(details ?? {})) {
    if (SENSITIVE_DETAIL_KEY.test(key) || SENSITIVE_DETAIL_NAME.test(key)) continue;
    if (value === undefined) continue;
    if (key === 'url' && typeof value === 'string') {
      clean.url = redactGeminiUrl(value);
      continue;
    }
    if (typeof value === 'string' && value.length > 500) {
      clean[key] = `${value.slice(0, 200)}…`;
      continue;
    }
    if (Array.isArray(value)) {
      clean[key] = value.slice(0, 20);
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

/** Base typed error: a stable code plus sanitized details (no prompts/tokens). */
export class GeminiError extends Error {
  constructor(code, message, details = {}) {
    super(String(message ?? 'Gemini backend error'));
    this.name = new.target.name;
    this.code = code;
    this.details = sanitizeDetails(details);
  }
}

export class GeminiModelUnavailableError extends GeminiError {
  constructor(message, details = {}) {
    super('model-unavailable', message, details);
  }
}

export class GeminiReasoningUnavailableError extends GeminiError {
  constructor(message, details = {}) {
    super('reasoning-unavailable', message, details);
  }
}

export class GeminiGlicUnavailableError extends GeminiError {
  constructor(message, details = {}) {
    super('glic-unavailable', message, details);
  }
}

export class GeminiLoginRequiredError extends GeminiError {
  constructor(message, details = {}) {
    super('login-required', message, details);
  }
}

export class GeminiTimeoutError extends GeminiError {
  constructor(message, details = {}) {
    super('timeout', message, details);
  }
}

export class GeminiDomError extends GeminiError {
  constructor(codeOrMessage, messageOrDetails, maybeDetails) {
    if (typeof messageOrDetails === 'string') {
      super(codeOrMessage, messageOrDetails, maybeDetails ?? {});
    } else {
      super('dom', codeOrMessage, messageOrDetails ?? {});
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Reasoning state                                                            */
/* -------------------------------------------------------------------------- */

/** Find the localized reasoning label inside arbitrary row text. */
export function findReasoningLabel(value) {
  const source = collapseText(value);
  if (!source) return '';
  const lower = source.toLowerCase();
  for (const marker of REASONING_MARKERS) {
    const index = lower.indexOf(marker);
    if (index >= 0) return source.slice(index, index + marker.length);
  }
  return '';
}

function hasCheckedClass(className) {
  const value = String(className ?? '').toLowerCase();
  if (/(?:^|[\s-])unchecked(?:$|[\s-])/.test(value)) return false;
  return (
    /(?:^|[\s-])(?:checked|selected|on)(?:$|[\s-])/.test(value) ||
    /(?:mdc-switch--checked|mat-mdc-slide-toggle-checked|mat-checked)/.test(value)
  );
}

/**
 * Pure parser for a reasoning switch snapshot.
 * Input shape: { found, ariaChecked, ariaDisabled, className, checked, text }.
 * Returns { present, enabled, disabled, label }; missing switch is not guessed.
 */
export function extractReasoningState(node = {}) {
  if (!node || node.found === false) {
    return { present: false, enabled: false, disabled: false, label: '' };
  }
  const className = String(node.className ?? '');
  const ariaChecked = node.ariaChecked == null ? '' : String(node.ariaChecked).toLowerCase();
  const ariaDisabled = node.ariaDisabled == null ? '' : String(node.ariaDisabled).toLowerCase();
  const disabled =
    ariaDisabled === 'true' ||
    node.disabled === true ||
    /(?:^|[\s-])disabled(?:$|[\s-])/.test(className.toLowerCase());

  let enabled;
  if (ariaChecked === 'true') enabled = true;
  else if (ariaChecked === 'false') enabled = false;
  else if (node.checked === true) enabled = true;
  else if (node.checked === false) enabled = false;
  else enabled = hasCheckedClass(className);

  return {
    present: true,
    enabled,
    disabled,
    label: node.label || findReasoningLabel(node.text)
  };
}

/* -------------------------------------------------------------------------- */
/* Reasoning levels (Glic)                                                    */
/* -------------------------------------------------------------------------- */

function hasReasoningSectionMarker(value) {
  const text = collapseText(value).toLowerCase();
  if (!text) return false;
  return REASONING_SECTION_MARKERS.some((marker) => text.includes(marker));
}

/**
 * Parse a reasoning level row. Live examples:
 *   "Низкий Быстро и эффективно" -> low / "Низкий" / "Быстро и эффективно"
 *   "Средний Умеренный"         -> medium / "Средний" / "Умеренный"
 *   "Высокий Глубокий"          -> high / "Высокий" / "Глубокий"
 */
export function parseReasoningOptionText(value) {
  const text = collapseText(value);
  if (!text) return { level: null, label: '', description: '' };
  const lower = text.toLowerCase();
  for (const level of REASONING_LEVELS) {
    const aliases = [...REASONING_LEVEL_ALIASES[level]].sort((a, b) => b.length - a.length);
    for (const alias of aliases) {
      const needle = alias.toLowerCase();
      if (
        lower === needle ||
        lower.startsWith(`${needle} `) ||
        lower.startsWith(`${needle}:`) ||
        lower.startsWith(`${needle},`) ||
        lower.startsWith(`${needle} \u2014`) ||
        lower.startsWith(`${needle} -`)
      ) {
        return {
          level,
          label: text.slice(0, needle.length),
          description: cleanEdge(text.slice(needle.length))
        };
      }
    }
  }
  return { level: null, label: '', description: '' };
}

/** Best-effort level key at the start of an option row. */
export function reasoningLevelFromText(value) {
  return parseReasoningOptionText(value).level;
}

/**
 * Normalize a CLI reasoning value: low|medium|high, RU labels and booleans
 * (true -> high, false -> low). Returns null for an unknown value.
 */
export function normalizeReasoningLevel(value) {
  if (value === true) return 'high';
  if (value === false) return 'low';
  if (value == null) return null;
  const text = collapseText(value).toLowerCase();
  if (!text) return null;
  for (const level of REASONING_LEVELS) {
    const aliases = REASONING_LEVEL_ALIASES[level];
    if (aliases.some((alias) => text === alias || text.startsWith(`${alias} `))) return level;
  }
  return null;
}

function isReasoningOptionItem(item, parsed) {
  if (!item || item.role !== 'menuitemradio') return false;
  const option = parseReasoningOptionText(item.text);
  if (!option.level) return false;
  const parentLabel = collapseText(item.parentLabel);
  if (hasReasoningSectionMarker(parentLabel)) return true;
  // Flat variant: a level row without a model key and without another section.
  return !parentLabel && !parsed?.key;
}

function isReasoningSectionItem(item, parsed) {
  if (!item || parsed?.key) return false;
  return item.role === 'menuitem' && hasReasoningSectionMarker(item.text);
}

/**
 * Extract the Glic reasoning level radios from a menu snapshot.
 * Returns { present, level, options } where options are in DOM order and
 * level is the checked one (null when nothing is checked or the section is absent).
 */
export function extractReasoningLevels(snapshot = {}) {
  const options = [];
  const indexByLevel = new Map();
  for (const item of snapshot.items ?? []) {
    const parsed = modelItemFromText(item.text);
    if (!isReasoningOptionItem(item, parsed)) continue;
    const option = parseReasoningOptionText(item.text);
    if (!option.level) continue;
    const checked = String(item.ariaChecked ?? '').toLowerCase() === 'true';
    const locked = item.hasLock === true || item.lock === true;
    const upsell = /^upsell_/i.test(String(item.modeId ?? ''));
    const entry = {
      level: option.level,
      label: option.label || option.level,
      description: option.description,
      checked,
      enabled:
        String(item.ariaDisabled ?? '').toLowerCase() !== 'true' && !locked && !upsell
    };
    if (!indexByLevel.has(option.level)) {
      indexByLevel.set(option.level, options.length);
      options.push(entry);
    } else if (checked) {
      options[indexByLevel.get(option.level)] = entry;
    }
  }
  const selected = options.find((option) => option.checked) ?? null;
  return { present: options.length > 0, level: selected?.level ?? null, options };
}

function emptyReasoning() {
  return {
    present: false,
    level: null,
    options: [],
    kind: null,
    enabled: false,
    disabled: false,
    label: ''
  };
}

/**
 * Combined reasoning view: Glic level radios first, then the older binary
 * [role="switch"] UI. Missing reasoning is reported as present:false.
 */
export function extractReasoning(snapshot = {}) {
  const levels = extractReasoningLevels(snapshot);
  if (levels.present) return { ...levels, kind: 'levels' };
  const state = extractReasoningState(snapshot.reasoning);
  if (!state.present) return emptyReasoning();
  return {
    present: true,
    level: state.enabled ? 'high' : 'low',
    options: [],
    kind: 'switch',
    enabled: state.enabled,
    disabled: state.disabled,
    label: state.label
  };
}

/** Pick one reasoning option by level (used by setReasoning and tests). */
export function pickReasoningOption(snapshot, value) {
  const level = normalizeReasoningLevel(value);
  if (!level) return null;
  return extractReasoningLevels(snapshot).options.find((option) => option.level === level) ?? null;
}

/* -------------------------------------------------------------------------- */
/* Page-side expressions (pure string builders, compilable without a browser) */
/* -------------------------------------------------------------------------- */

/** Snapshot of the Gemini page readiness, login wall and consent state. */
export function geminiPageStateExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], mat-dialog-container')).filter(isVisible);
    const dialogText = dialogs.map((el) => (el.innerText || '').toLowerCase()).join(' | ');
    const loginDialog = dialogs.some((el) => /(?:войти|sign in|choose an account)/i.test(el.innerText || ''));
    const consentDialog = dialogs.some((el) => /(?:принять все|accept all|отклонить все|reject all)/i.test(el.innerText || ''));
    const loginMarkers = ${JSON.stringify(LOGIN_TEXT_MARKERS)};
    const consentMarkers = ${JSON.stringify(CONSENT_TEXT_MARKERS)};
    const button = document.querySelector(${JSON.stringify(MODEL_BUTTON_SELECTOR)});
    const textbox = document.querySelector(${JSON.stringify(TEXTBOX_SELECTOR)});
    const hasChat = Boolean(button && textbox);
    // Chat text can echo the prompt itself (e.g. the agent reads this file), so
    // narrow body markers are only trustworthy while no chat is rendered.
    const lower = hasChat ? '' : (document.body ? document.body.innerText || '' : '').toLowerCase();
    return {
      url: location.href,
      host: location.hostname,
      title: document.title || '',
      readyState: document.readyState || '',
      hasModelButton: Boolean(button),
      hasTextbox: Boolean(textbox),
      hasChat,
      loginRequired:
        location.hostname === 'accounts.google.com' ||
        loginDialog ||
        loginMarkers.some((marker) => dialogText.includes(marker) || lower.includes(marker)),
      consentRequired:
        location.hostname === 'consent.google.com' ||
        consentDialog ||
        consentMarkers.some((marker) => dialogText.includes(marker) || lower.includes(marker))
    };
  })()`;
}

/** Snapshot of the open model menu: button, gem-menu-item rows, reasoning switch. */
export function menuSnapshotExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const button = document.querySelector(${JSON.stringify(MODEL_BUTTON_SELECTOR)});
    const items = Array.from(document.querySelectorAll('gem-menu-item'))
      .filter(isVisible)
      .map((el) => {
        const modeId = el.getAttribute('data-mode-id') || '';
        const parent = el.parentElement ? el.parentElement.closest('gem-menu-item') : null;
        const parentLabel = parent
          ? collapse(parent.innerText || parent.textContent || '')
          : '';
        const lockIcon = Boolean(el.querySelector(
          'mat-icon[data-mat-icon-name="lock"], [data-mat-icon-name="lock"], [aria-label*="Заблок"], [aria-label*="locked" i]'
        ));
        return {
          text: collapse(el.innerText || el.textContent || ''),
          role: el.getAttribute('role') || '',
          ariaChecked: el.getAttribute('aria-checked'),
          ariaDisabled: el.getAttribute('aria-disabled'),
          modeId,
          testId: el.getAttribute('data-test-id') || '',
          parentLabel,
          hasLock: lockIcon || /^upsell_/i.test(modeId)
        };
      });
    const markers = ${JSON.stringify(REASONING_MARKERS)};
    const contextText = (el) => {
      const own = el.getAttribute('aria-label') || '';
      const row = el.closest('gem-menu-item, [role="menuitem"], [role="listitem"], .settings-row, .setting-item, label');
      const holder = row && row !== el ? row : el.parentElement;
      return collapse((holder && holder.innerText ? holder.innerText : '') + ' ' + own);
    };
    let switches = Array.from(document.querySelectorAll('[role="switch"]')).filter(isVisible);
    if (!switches.length) {
      switches = Array.from(
        document.querySelectorAll('mat-slide-toggle, .mat-mdc-slide-toggle, .mat-slide-toggle')
      ).filter(isVisible);
    }
    const hit = switches.find((el) => {
      const text = contextText(el).toLowerCase();
      return markers.some((marker) => text.includes(marker));
    }) || null;
    const classNameOf = (el) => (typeof el.className === 'string' ? el.className : '');
    return {
      button: button
        ? {
            found: true,
            text: (button.innerText || '').trim(),
            ariaLabel: button.getAttribute('aria-label') || '',
            ariaExpanded: button.getAttribute('aria-expanded'),
            ariaDisabled: button.getAttribute('aria-disabled')
          }
        : { found: false, text: '', ariaLabel: '', ariaExpanded: null, ariaDisabled: null },
      items,
      reasoning: hit
        ? {
            found: true,
            ariaChecked: hit.getAttribute('aria-checked'),
            ariaDisabled: hit.getAttribute('aria-disabled'),
            className: classNameOf(hit),
            checked: hit.checked === true ? true : hit.checked === false ? false : null,
            text: contextText(hit)
          }
        : { found: false, ariaChecked: null, ariaDisabled: null, className: '', checked: null, text: '' }
    };
  })()`;
}

/** Snapshot of the composer (rich textbox) text. */
export function composerSnapshotExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const el = document.querySelector(${JSON.stringify(TEXTBOX_SELECTOR)});
    if (!el) return { found: false, text: '', aria: '' };
    return {
      found: true,
      text: el.innerText || el.textContent || '',
      aria: el.getAttribute('aria-label') || '',
      tag: el.tagName || ''
    };
  })()`;
}

/** Readiness snapshot: focused, editable, visible composer on a focused page. */
export function composerReadinessExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const el = document.querySelector(${JSON.stringify(TEXTBOX_SELECTOR)});
    const active = document.activeElement;
    if (!el) {
      return {
        found: false,
        editable: false,
        visible: false,
        focused: false,
        hasFocus: document.hasFocus(),
        activeTag: active ? active.tagName : '',
        activeLabel: active ? (active.getAttribute('aria-label') || '') : '',
        visibility: document.visibilityState
      };
    }
    const rect = el.getBoundingClientRect();
    return {
      found: true,
      editable: el.getAttribute('contenteditable') === 'true' || el.getAttribute('role') === 'textbox',
      visible: Boolean(rect && rect.width > 0 && rect.height > 0),
      focused: Boolean(active && (active === el || el.contains(active))),
      hasFocus: document.hasFocus(),
      activeTag: active ? active.tagName : '',
      activeLabel: active ? (active.getAttribute('aria-label') || '') : '',
      visibility: document.visibilityState
    };
  })()`;
}

/** Send-button candidates with geometry for a trusted CDP mouse click. */
export function sendButtonCandidatesExpression() {
  return `(() => {
    /* glic-send-candidates */
    ${PAGE_HELPERS}
    const selectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const seen = new Set();
    const out = [];
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (!el || seen.has(el)) continue;
        seen.add(el);
        const rect = el.getBoundingClientRect();
        out.push({
          selector,
          tag: el.tagName,
          ariaLabel: el.getAttribute('aria-label') || '',
          testId: el.getAttribute('data-test-id') || '',
          disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
          visible: Boolean(rect && rect.width > 0 && rect.height > 0),
          x: rect ? rect.x : 0,
          y: rect ? rect.y : 0,
          width: rect ? rect.width : 0,
          height: rect ? rect.height : 0
        });
      }
    }
    return out;
  })()`;
}

/** Focus/dialog/overlay diagnostics with labels only, never prompt text. */
export function submitDiagnosticsExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const composer = document.querySelector(${JSON.stringify(TEXTBOX_SELECTOR)});
    const dialogNodes = Array.from(
      document.querySelectorAll('[role="dialog"], [role="alertdialog"], cr-dialog')
    );
    const dialogs = dialogNodes.slice(0, 10).map((el) => ({
      tag: el.tagName,
      role: el.getAttribute('role') || '',
      ariaLabel: el.getAttribute('aria-label') || ''
    }));
    let overlay = null;
    if (composer) {
      const rect = composer.getBoundingClientRect();
      const el = document.elementFromPoint(
        rect.x + Math.min(20, Math.max(1, rect.width / 2)),
        rect.y + Math.min(10, Math.max(1, rect.height / 2))
      );
      if (el) {
        overlay = {
          tag: el.tagName,
          role: el.getAttribute('role') || '',
          ariaLabel: el.getAttribute('aria-label') || ''
        };
      }
    }
    return {
      hasFocus: document.hasFocus(),
      visibility: document.visibilityState,
      activeTag: document.activeElement ? document.activeElement.tagName : '',
      activeLabel: document.activeElement
        ? document.activeElement.getAttribute('aria-label') || ''
        : '',
      dialogCount: dialogs.length,
      dialogs,
      overlay
    };
  })()`;
}

/** Activation snapshot: tab visible and page focused before typing. */
export function geminiActivationExpression() {
  return `(() => {
    /* glic-activation */
    return {
      visibility: document.visibilityState,
      hasFocus: document.hasFocus(),
      activeTag: document.activeElement ? document.activeElement.tagName : '',
      activeLabel: document.activeElement ? (document.activeElement.getAttribute('aria-label') || '') : ''
    };
  })()`;
}

/** A composer is usable only when it is editable, visible, focused and the page has focus. */
export function isComposerReady(state = {}) {
  return Boolean(
    state.found === true &&
      state.editable === true &&
      state.visible === true &&
      state.focused === true &&
      state.hasFocus === true &&
      state.visibility === 'visible'
  );
}

/** Pick the first visible, enabled send button with real geometry. */
export function pickSendButton(candidates = []) {
  if (!Array.isArray(candidates)) return null;
  return (
    candidates.find(
      (candidate) =>
        candidate &&
        candidate.visible !== false &&
        candidate.disabled !== true &&
        Number(candidate.width) > 0 &&
        Number(candidate.height) > 0
    ) ?? null
  );
}

/** Snapshot of user-query containers, used to confirm the prompt was sent. */
export function userQuerySnapshotExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const nodes = Array.from(
      document.querySelectorAll('user-query, .user-query, [data-test-id="user-query"], .query-text')
    )
      .filter(isVisible)
      .filter((el) => collapse(el.innerText || el.textContent || ''));
    const top = nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
    return {
      count: top.length,
      lastText: top.length
        ? collapse(top[top.length - 1].innerText || top[top.length - 1].textContent || '')
        : ''
    };
  })()`;
}

/** Snapshot of the latest model answer; html=true is for the final extraction only. */
export function answerSnapshotExpression({ includeHtml = false } = {}) {
  const htmlLine = includeHtml ? "html: latest ? latest.outerHTML : ''" : "html: ''";
  return `(() => {
    ${PAGE_HELPERS}
    const selectors = ${JSON.stringify(RESPONSE_SELECTORS)};
    const collect = (selector) => {
      const nodes = Array.from(document.querySelectorAll(selector))
        .filter(isVisible)
        .filter((el) => collapse(el.innerText || el.textContent || ''));
      return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
    };
    let nodes = [];
    for (const selector of selectors) {
      nodes = collect(selector);
      if (nodes.length) break;
    }
    const count = nodes.length;
    const latest = count ? nodes[count - 1] : null;
    const stopButtons = Array.from(
      document.querySelectorAll('button[aria-label*="Остановить"], button[aria-label*="Stop"], [data-test-id*="stop"]')
    ).filter(isVisible);
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], mat-dialog-container')).filter(isVisible);
    const dialogText = dialogs.map((el) => (el.innerText || '').toLowerCase()).join(' | ');
    const loginDialog = dialogs.some((el) => /(?:войти|sign in|choose an account)/i.test(el.innerText || ''));
    const loginMarkers = ${JSON.stringify(LOGIN_TEXT_MARKERS)};
    return {
      url: location.href,
      title: document.title || '',
      count,
      text: latest ? latest.innerText || latest.textContent || '' : '',
      ${htmlLine},
      busy: stopButtons.length > 0,
      loginRequired:
        location.hostname === 'accounts.google.com' ||
        loginDialog ||
        loginMarkers.some((marker) => dialogText.includes(marker))
    };
  })()`;
}

function clickModelButtonExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const button =
      document.querySelector(${JSON.stringify(MODEL_BUTTON_SELECTOR)}) ||
      Array.from(document.querySelectorAll('button')).find((el) => {
        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
        return aria.includes('выбор режима') || aria.includes('mode picker') || aria.includes('model picker');
      });
    if (!button) return { found: false };
    button.click();
    return { found: true, text: collapse(button.innerText || '') };
  })()`;
}

function clickMenuItemExpression(text, modeId = '') {
  const wantedText = JSON.stringify(String(text ?? ''));
  const wantedMode = JSON.stringify(String(modeId ?? ''));
  return `(() => {
    ${PAGE_HELPERS}
    const items = Array.from(document.querySelectorAll('gem-menu-item'));
    const el =
      items.find((item) => collapse(item.innerText || item.textContent || '') === ${wantedText}) ||
      (${wantedMode}
        ? items.find((item) => item.getAttribute('data-mode-id') === ${wantedMode})
        : null);
    if (!el) return { clicked: false };
    el.click();
    return { clicked: true, text: collapse(el.innerText || el.textContent || '') };
  })()`;
}

function menuItemRectExpression(text, modeId = '') {
  const wantedText = JSON.stringify(String(text ?? ''));
  const wantedMode = JSON.stringify(String(modeId ?? ''));
  return `(() => {
    ${PAGE_HELPERS}
    const items = Array.from(document.querySelectorAll('gem-menu-item'));
    const el =
      items.find((item) => collapse(item.innerText || item.textContent || '') === ${wantedText}) ||
      (${wantedMode}
        ? items.find((item) => item.getAttribute('data-mode-id') === ${wantedMode})
        : null);
    if (!el) return { found: false };
    const rect = el.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return { found: false };
    return { found: true, x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  })()`;
}

function clickReasoningExpression() {
  return `(() => {
    /* glic-reasoning-switch-click */
    ${PAGE_HELPERS}
    const markers = ${JSON.stringify(REASONING_MARKERS)};
    const contextText = (el) => {
      const own = el.getAttribute('aria-label') || '';
      const row = el.closest('gem-menu-item, [role="menuitem"], [role="listitem"], .settings-row, .setting-item, label');
      const holder = row && row !== el ? row : el.parentElement;
      return collapse((holder && holder.innerText ? holder.innerText : '') + ' ' + own);
    };
    let switches = Array.from(document.querySelectorAll('[role="switch"]')).filter(isVisible);
    if (!switches.length) {
      switches = Array.from(
        document.querySelectorAll('mat-slide-toggle, .mat-mdc-slide-toggle, .mat-slide-toggle')
      ).filter(isVisible);
    }
    const el = switches.find((node) => {
      const text = contextText(node).toLowerCase();
      return markers.some((marker) => text.includes(marker));
    });
    if (!el) return { found: false };
    const target = el.matches('button, [role="switch"]')
      ? el
      : el.querySelector('button, [role="switch"], .mdc-switch, .mdc-switch__track') || el;
    target.click();
    return { found: true, tag: target.tagName || '' };
  })()`;
}

function clickReasoningLevelExpression(level) {
  const aliases = REASONING_LEVEL_ALIASES[level] || [];
  return `(() => {
    /* glic-reasoning-level-click */
    ${PAGE_HELPERS}
    const aliases = ${JSON.stringify(aliases)};
    const markers = ${JSON.stringify(REASONING_SECTION_MARKERS)};
    const items = Array.from(document.querySelectorAll('gem-menu-item[role="menuitemradio"]')).filter(isVisible);
    const parentLabel = (el) => {
      const parent = el.parentElement ? el.parentElement.closest('gem-menu-item') : null;
      return parent ? collapse(parent.innerText || parent.textContent || '') : '';
    };
    const inSection = (el) => {
      const text = parentLabel(el).toLowerCase();
      return markers.some((marker) => text.includes(marker));
    };
    const matches = (el) => {
      const text = collapse(el.innerText || el.textContent || '').toLowerCase();
      return aliases.some((alias) => text === alias || text.startsWith(alias + ' '));
    };
    const el = items.find((node) => matches(node) && inSection(node))
      || items.find((node) => matches(node));
    if (!el) return { found: false };
    el.click();
    return { found: true, text: collapse(el.innerText || el.textContent || '') };
  })()`;
}

/**
 * The Glic reasoning row is collapsed until clicked; this expands it so the
 * child menuitemradio levels enter the visible DOM.
 */
function expandReasoningSectionExpression() {
  return `(() => {
    /* glic-expand-reasoning */
    ${PAGE_HELPERS}
    const markers = ${JSON.stringify(REASONING_SECTION_MARKERS)};
    const rows = Array.from(document.querySelectorAll('gem-menu-item[role="menuitem"]')).filter(isVisible);
    const row = rows.find((el) => {
      const text = collapse(el.innerText || el.textContent || '').toLowerCase();
      return markers.some((marker) => text.includes(marker));
    });
    if (!row) return { found: false };
    row.click();
    return { found: true, text: collapse(row.innerText || row.textContent || '') };
  })()`;
}

function focusComposerExpression() {
  return `(() => {
    ${PAGE_HELPERS}
    const el = document.querySelector(${JSON.stringify(TEXTBOX_SELECTOR)});
    if (!el) return { found: false };
    el.focus();
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      // The caret is best effort; insertText still targets the focused editor.
    }
    return { found: true, aria: el.getAttribute('aria-label') || '', tag: el.tagName || '' };
  })()`;
}

function insertTextFallbackExpression(text) {
  return `(() => {
    const value = ${JSON.stringify(String(text ?? ''))};
    try {
      return { inserted: document.execCommand('insertText', false, value) };
    } catch {
      return { inserted: false };
    }
  })()`;
}

function clickSendButtonExpression() {
  return `(() => {
    /* glic-click-send */
    ${PAGE_HELPERS}
    const selectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    for (const selector of selectors) {
      const el = Array.from(document.querySelectorAll(selector)).find(
        (node) =>
          isVisible(node) &&
          node.disabled !== true &&
          node.getAttribute('aria-disabled') !== 'true'
      );
      if (el) {
        el.click();
        return { clicked: true, selector };
      }
    }
    return { clicked: false };
  })()`;
}

/* -------------------------------------------------------------------------- */
/* HTML parsing helpers (synthetic-fixture testable)                          */
/* -------------------------------------------------------------------------- */

function htmlTextWithSpaces(node) {
  const parts = [];
  const walk = (current) => {
    if (!current) return;
    if (current.nodeType === 3) {
      const text = collapseText(current.textContent);
      if (text) parts.push(text);
      return;
    }
    if (current.nodeType !== 1) return;
    for (const child of current.childNodes ?? []) walk(child);
  };
  walk(node);
  return parts.join(' ');
}

function closestHtmlAncestor(node, tagNames) {
  let current = node?.parentNode;
  while (current) {
    if (tagNames.includes(lowerTag(current))) return current;
    current = current.parentNode;
  }
  return null;
}

function htmlReasoningContext(node) {
  const row = closestHtmlAncestor(node, ['gem-menu-item', 'mat-list-item', 'label']);
  const holder = row ?? node?.parentNode;
  const text = `${holder?.textContent ?? ''} ${node?.getAttribute?.('aria-label') ?? ''}`;
  return collapseText(text);
}

function htmlClassName(node) {
  const value = node?.getAttribute?.('class');
  return typeof value === 'string' ? value : '';
}

function reasoningNodeFromHtml(root) {
  const candidates = root.querySelectorAll(
    '[role="switch"], mat-slide-toggle, .mat-mdc-slide-toggle, .mat-slide-toggle'
  );
  const hit = candidates.find((node) => {
    const text = htmlReasoningContext(node).toLowerCase();
    return REASONING_MARKERS.some((marker) => text.includes(marker));
  });
  if (!hit) {
    return { found: false, ariaChecked: null, ariaDisabled: null, className: '', checked: null, text: '' };
  }
  return {
    found: true,
    ariaChecked: hit.getAttribute('aria-checked'),
    ariaDisabled: hit.getAttribute('aria-disabled'),
    className: htmlClassName(hit),
    checked: null,
    text: htmlReasoningContext(hit)
  };
}

/**
 * Parse a synthetic menu HTML fixture into the same snapshot shape produced by
 * menuSnapshotExpression(). Used by tests; live code reads the real DOM.
 */
export function menuSnapshotFromHtml(html) {
  const root = parse(String(html ?? ''));
  const buttonEl = root.querySelector(MODEL_BUTTON_SELECTOR);
  const items = root.querySelectorAll('gem-menu-item').map((el) => {
    const modeId = el.getAttribute('data-mode-id') || '';
    const parent = closestHtmlAncestor(el, ['gem-menu-item']);
    const parentLabel = parent ? htmlTextWithSpaces(parent) : '';
    const lockIcon = Boolean(
      el.querySelector('mat-icon[data-mat-icon-name="lock"], [data-mat-icon-name="lock"]')
    );
    return {
      text: htmlTextWithSpaces(el),
      role: el.getAttribute('role') || '',
      ariaChecked: el.getAttribute('aria-checked'),
      ariaDisabled: el.getAttribute('aria-disabled'),
      modeId,
      testId: el.getAttribute('data-test-id') || '',
      parentLabel,
      hasLock: lockIcon || /^upsell_/i.test(modeId)
    };
  });
  return {
    button: buttonEl
      ? {
          found: true,
          text: collapseText(buttonEl.textContent),
          ariaLabel: buttonEl.getAttribute('aria-label') || '',
          ariaExpanded: buttonEl.getAttribute('aria-expanded'),
          ariaDisabled: buttonEl.getAttribute('aria-disabled')
        }
      : { found: false, text: '', ariaLabel: '', ariaExpanded: null, ariaDisabled: null },
    items,
    reasoning: reasoningNodeFromHtml(root)
  };
}

function isSignInItem(item, parsed) {
  const testId = String(item?.testId ?? '').toLowerCase();
  if (testId.includes('sign-in') || testId.includes('signin')) return true;
  if (parsed?.key) return false;
  if (/^(?:войти|вход|sign in|log in)(?=$|\s)/iu.test(collapseText(item?.text))) return true;
  return String(item?.role ?? '') === 'menuitem';
}

/**
 * Normalize raw gem-menu-item rows into the public model list shape.
 * The sign-in row is excluded; unknown rows without a model key are excluded
 * unless they carry role="menuitemradio" (future model rows keep that role).
 */
export function modelsFromMenuSnapshot(snapshot = {}) {
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const models = [];
  const seen = new Set();
  for (const item of items) {
    const text = collapseText(item.text);
    if (!text) continue;
    const parsed = modelItemFromText(text);
    if (isSignInItem(item, parsed)) continue;
    if (isReasoningSectionItem(item, parsed)) continue;
    if (isReasoningOptionItem(item, parsed)) continue;
    if (item.role !== 'menuitemradio' && !parsed.key) continue;

    const modeId = String(item.modeId ?? '');
    const upsell = /^upsell_/i.test(modeId);
    const locked = item.hasLock === true || item.lock === true;
    const model = {
      label: parsed.label || text,
      model: parsed.model ?? text,
      description: parsed.description,
      enabled:
        String(item.ariaDisabled ?? '').toLowerCase() !== 'true' && !locked && !upsell,
      locked,
      upsell,
      checked: String(item.ariaChecked ?? '').toLowerCase() === 'true',
      modeId
    };
    const dedupeKey = `${model.label}|${model.model}|${model.modeId}|${model.checked}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    models.push(model);
  }
  return models;
}

/* -------------------------------------------------------------------------- */
/* Markdown answer rendering                                                  */
/* -------------------------------------------------------------------------- */

const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'button',
  'mat-icon',
  'svg',
  'path',
  'img',
  'video',
  'audio',
  'source',
  'iframe',
  'object',
  'embed',
  'input',
  'textarea',
  'select',
  'option',
  'canvas'
]);

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'figure',
  'figcaption',
  'details',
  'summary',
  'message-content',
  'model-response',
  'response-element',
  'markdown'
]);

function lowerTag(node) {
  return String(node?.tagName ?? '').toLowerCase();
}

function rawText(node) {
  let out = '';
  for (const child of node.childNodes ?? []) {
    if (child.nodeType === 3) out += child.textContent;
    else if (child.nodeType === 1 && !SKIP_TAGS.has(lowerTag(child))) out += rawText(child);
  }
  return out;
}

function codeLanguage(node) {
  const source = [
    node.getAttribute?.('data-language'),
    node.getAttribute?.('class'),
    node.innerHTML
  ]
    .filter(Boolean)
    .join(' ');
  const match = source.match(/(?:language|lang)-([\w+#.-]+)/i);
  return match ? match[1].toLowerCase() : '';
}

/**
 * node-html-parser keeps <pre> content as raw HTML text, so parse the inner
 * markup again to get the actual code and drop any copy-button text.
 */
function preText(node) {
  const inner = String(node.innerHTML ?? '');
  if (!inner.trim()) return '';
  try {
    return rawText(parse(inner));
  } catch {
    return inner;
  }
}

function wrapInline(marker, inner) {
  const core = String(inner ?? '').trim();
  if (!core) return '';
  const lead = /^\s/u.test(inner) ? ' ' : '';
  const trail = /\s$/u.test(inner) ? ' ' : '';
  return `${lead}${marker}${core}${marker}${trail}`;
}

function isDescendantOf(node, ancestor) {
  let current = node.parentNode;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentNode;
  }
  return false;
}

function closestTable(node) {
  let current = node?.parentNode;
  while (current) {
    if (lowerTag(current) === 'table') return current;
    current = current.parentNode;
  }
  return null;
}

function renderTable(node, renderChildren) {
  const rows = [];
  for (const row of node.querySelectorAll('tr')) {
    if (closestTable(row) !== node) continue;
    const cells = [];
    let header = true;
    for (const cell of row.childNodes) {
      if (cell.nodeType !== 1) continue;
      const tag = lowerTag(cell);
      if (tag !== 'td' && tag !== 'th') continue;
      if (tag !== 'th') header = false;
      const value = renderChildren(cell)
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\|/g, '\\|');
      cells.push(value);
    }
    if (cells.length) rows.push({ cells, header });
  }
  if (!rows.length) return '';
  const lines = rows.map((row) => `| ${row.cells.join(' | ')} |`);
  if (rows[0].header && rows.length > 1) {
    lines.splice(1, 0, `| ${rows[0].cells.map(() => '---').join(' | ')} |`);
  }
  return `\n\n${lines.join('\n')}\n\n`;
}

function renderList(node, renderChildren) {
  const ordered = lowerTag(node) === 'ol';
  let index = Number.parseInt(node.getAttribute('start') ?? '1', 10);
  if (!Number.isFinite(index)) index = 1;
  const lines = [];
  for (const child of node.childNodes) {
    if (child.nodeType !== 1 || lowerTag(child) !== 'li') continue;
    const text = renderChildren(child).trim().replace(/\n{2,}/g, '\n');
    if (!text) continue;
    lines.push(`${ordered ? `${index}.` : '-'} ${text}`);
    index += 1;
  }
  return lines.length ? `\n\n${lines.join('\n')}\n\n` : '';
}

function renderBlockquote(node, renderChildren) {
  const inner = renderChildren(node).trim();
  if (!inner) return '';
  const lines = inner.split('\n').map((line) => (line.trim() ? `> ${line.trim()}` : '>'));
  return `\n\n${lines.join('\n')}\n\n`;
}

function renderAnswerNode(node, renderChildren) {
  if (!node) return '';
  if (node.nodeType === 3) return String(node.textContent ?? '').replace(/\s+/g, ' ');
  if (node.nodeType !== 1) return '';
  const tag = lowerTag(node);
  if (SKIP_TAGS.has(tag)) return '';
  if (/code-block-(?:header|footer|toolbar|decoration)/i.test(String(node.getAttribute?.('class') ?? ''))) {
    return '';
  }

  switch (tag) {
    case 'br':
      return '\n';
    case 'hr':
      return '\n\n---\n\n';
    case 'pre': {
      const code = preText(node).replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
      if (!code.trim()) return '';
      const fence = code.includes('```') ? '````' : '```';
      const language = codeLanguage(node);
      return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
    }
    case 'code': {
      const text = collapseText(node.textContent);
      if (!text) return '';
      const fence = text.includes('`') ? '``' : '`';
      return `${fence}${text}${fence}`;
    }
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number(tag.slice(1));
      const text = renderChildren(node).replace(/\s+/g, ' ').trim();
      return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
    }
    case 'ul':
    case 'ol':
      return renderList(node, renderChildren);
    case 'li': {
      const text = renderChildren(node).trim();
      return text ? `\n- ${text}` : '';
    }
    case 'blockquote':
      return renderBlockquote(node, renderChildren);
    case 'table':
      return renderTable(node, renderChildren);
    case 'a': {
      const text = renderChildren(node).trim();
      const href = String(node.getAttribute('href') ?? '').trim();
      if (!text) return '';
      if (!/^https?:\/\//i.test(href)) return text;
      return `[${text}](${href.replace(/\s+/g, '%20')})`;
    }
    case 'strong':
    case 'b':
      return wrapInline('**', renderChildren(node));
    case 'em':
    case 'i':
      return wrapInline('*', renderChildren(node));
    default:
      break;
  }

  if (BLOCK_TAGS.has(tag)) return `\n${renderChildren(node)}\n`;
  return renderChildren(node);
}

function renderAnswerHtml(html) {
  const root = parse(String(html ?? ''));
  const renderChildren = (node) => {
    let out = '';
    for (const child of node?.childNodes ?? []) out += renderAnswerNode(child, renderChildren);
    return out;
  };
  return renderChildren(root);
}

function tightenMarkdown(value) {
  const lines = String(value ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = false;
  for (const rawLine of lines) {
    if (/^\s*```/.test(rawLine)) fence = !fence;
    if (!fence && !rawLine.trim()) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    out.push(fence ? rawLine : rawLine.replace(/[ \t]+$/g, ''));
  }
  while (out.length && out[0] === '') out.shift();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

function stripPromptEcho(value, prompt) {
  const text = String(value ?? '');
  const needle = collapseText(prompt);
  if (!needle) return text;
  const trimmed = text.replace(/^\s+/u, '');
  if (collapseText(trimmed) === needle) return '';
  if (!trimmed.startsWith(needle)) return text;
  const rest = trimmed.slice(needle.length);
  if (!/^\s*\n/u.test(rest)) return text;
  return rest.replace(/^\s*\n+/u, '');
}

function stripAnswerFooter(value) {
  const text = String(value ?? '');
  const lower = text.toLowerCase();
  let cut = -1;
  for (const marker of FOOTER_MARKERS) {
    // The footer is at the very end; only cut when it sits in the tail so a
    // phrase quoted mid-answer never truncates the rest of the response.
    const index = lower.lastIndexOf(marker);
    if (index > 0 && index >= text.length - 500 && (cut < 0 || index < cut)) cut = index;
  }
  return cut >= 0 ? text.slice(0, cut).trimEnd() : text;
}

function isUiTailLabel(line) {
  const cleaned = normalizeLabelText(String(line ?? '').replace(/^\s*(?:[-*+]|\d+\.)\s+/u, ''));
  if (!cleaned) return false;
  if (UI_TAIL_LABELS.has(cleaned)) return true;
  return /^(?:показать больше|показать все|show more|show all)\b/u.test(cleaned) && cleaned.length <= 40;
}

function stripUiTail(value) {
  const lines = String(value ?? '').split('\n');
  while (lines.length) {
    const last = lines[lines.length - 1];
    if (!last.trim()) {
      lines.pop();
      continue;
    }
    if (isUiTailLabel(last)) {
      lines.pop();
      continue;
    }
    break;
  }
  return lines.join('\n');
}

/** Remove code-block UI labels anywhere in the answer, but never inside a fence. */
function stripCodeLabels(value) {
  const lines = String(value ?? '').split('\n');
  const out = [];
  let fence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence && CODE_LABEL_PATTERN.test(line.trim())) continue;
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Clean a rendered answer: drop a leading "Gemini said" label, the user query
 * echo, the Gemini footer and trailing action labels.
 */
export function cleanAnswerMarkdown(value, { prompt = '' } = {}) {
  let text = tightenMarkdown(String(value ?? ''));
  text = text.replace(/^(?:gemini(?:\s+(?:said|says|ответил|сказал))?\s*:?\s*\n+)/iu, '');
  text = text.replace(/^#{1,6}[ \t]*(?:Ответ Gemini|Gemini(?:\s+(?:ответ|says|said))?)[ \t]*\n+/iu, '');
  text = stripCodeLabels(text);
  text = stripPromptEcho(text, prompt);
  text = stripAnswerFooter(text);
  text = stripUiTail(text);
  return tightenMarkdown(text).trim();
}

/** Clean a plain innerText answer (same rules as the Markdown path). */
export function cleanAnswerText(value, { prompt = '' } = {}) {
  return cleanAnswerMarkdown(value, { prompt });
}

function latestResponseContainer(root) {
  for (const selector of RESPONSE_SELECTORS) {
    const nodes = root.querySelectorAll(selector).filter((node) => collapseText(node.textContent));
    if (!nodes.length) continue;
    const top = nodes.filter((node) => !nodes.some((other) => other !== node && isDescendantOf(node, other)));
    return top[top.length - 1];
  }
  return root;
}

/**
 * Extract the latest Gemini answer from response HTML as Markdown.
 * Reads the last model-response (or message-content fallback) only, so older
 * turns, the user query and the action toolbar never leak into the answer.
 */
export function extractAnswerFromHtml(html, { prompt = '' } = {}) {
  const source = String(html ?? '');
  if (!source.trim()) return '';
  const root = parse(source);
  const container = latestResponseContainer(root);
  return cleanAnswerMarkdown(renderAnswerHtml(container.toString()), { prompt });
}

/* -------------------------------------------------------------------------- */
/* Streaming stability helpers                                                */
/* -------------------------------------------------------------------------- */

/**
 * Pure text-stability tracker. The state must be threaded through the poll
 * loop; passing it back keeps the logic explicit and testable without timers.
 */
export function updateAnswerStability(previous = {}, text = '', now = Date.now()) {
  const current = String(text ?? '').trim();
  if (!current) return { text: null, since: 0, stableMs: 0 };
  if (current !== previous.text) return { text: current, since: now, stableMs: 0 };
  const since = previous.since > 0 ? previous.since : now;
  return { text: current, since, stableMs: Math.max(0, now - since) };
}

/** A non-empty answer that stopped streaming for STABLE_ANSWER_MS. */
export function isAnswerComplete({ text = '', stableMs = 0, busy = false } = {}) {
  if (busy === true) return false;
  if (!String(text).trim()) return false;
  return Number(stableMs) >= STABLE_ANSWER_MS;
}

/* -------------------------------------------------------------------------- */
/* CDP plumbing                                                              */
/* -------------------------------------------------------------------------- */

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function assertCdp(cdp) {
  if (!cdp || typeof cdp.call !== 'function') {
    throw new Error('This Gemini operation requires a CDP session from openGemini()');
  }
}

async function evaluate(cdp, expression, { timeoutMs = EVALUATE_TIMEOUT_MS, awaitPromise = false } = {}) {
  const response = await withTimeout(
    cdp.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise
    }),
    timeoutMs,
    'Timed out evaluating the Gemini page over CDP'
  );
  if (response?.exceptionDetails) {
    const description =
      response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'page evaluation failed';
    throw new GeminiDomError(
      'dom-evaluate',
      `Gemini page evaluation failed: ${String(description).split('\n')[0]}`,
      {}
    );
  }
  return response?.result?.value;
}

const KEY_CODES = {
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  KeyA: { key: 'a', code: 'KeyA', vk: 65 }
};

export function keyEventPayload(name, { modifiers = 0, type = 'keyDown' } = {}) {
  const spec = KEY_CODES[name];
  if (!spec) throw new Error(`Unknown key: ${name}`);
  const payload = {
    type,
    modifiers,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk
  };
  if (name === 'Enter' && type === 'keyDown') {
    payload.text = '\r';
    payload.unmodifiedText = '\r';
  }
  return payload;
}

async function pressKey(cdp, name, { modifiers = 0 } = {}) {
  await cdp.call(
    'Input.dispatchKeyEvent',
    keyEventPayload(name, { modifiers, type: 'keyDown' })
  );
  await cdp.call(
    'Input.dispatchKeyEvent',
    keyEventPayload(name, { modifiers, type: 'keyUp' })
  );
}

/** Trusted CDP mouse click at viewport coordinates; used for Angular send buttons. */
export async function dispatchTrustedClick(cdp, { x, y } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.call('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1
  });
  await cdp.call('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1
  });
  return true;
}

async function readPageState(cdp) {
  return evaluate(cdp, geminiPageStateExpression());
}

async function waitForChatPage(cdp, timeoutMs = PAGE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  while (Date.now() < deadline) {
    try {
      state = await readPageState(cdp);
    } catch {
      state = null;
    }
    if (state?.hasChat || state?.loginRequired || state?.consentRequired) return state;
    await delay(300);
  }
  return state;
}

function loginRequiredError(details = {}) {
  return new GeminiLoginRequiredError(
    'Gemini requires a signed-in Google account (or an accepted consent screen). Sign in once in the dedicated Chrome window opened by `gagent gemini auth`, then retry. The CLI never exports or reads cookies.',
    details
  );
}

function glicUnavailableError(details = {}) {
  return new GeminiGlicUnavailableError(
    'Glic chat is not available in this profile/tab. The Glic UI can render model and reasoning menus in a normal tab, but its chat transport needs the Glic webview side panel, which is not usable in this profile. Use the normal Gemini web app (`glic: false`) for chat; keep Glic mode for model/reasoning diagnostics only.',
    { mode: 'glic', ...details }
  );
}

async function ensureChatPage(cdp) {
  const state = await waitForChatPage(cdp, PAGE_TIMEOUT_MS);
  if (state?.loginRequired) {
    throw loginRequiredError({ stage: 'login', url: state.url });
  }
  if (state?.hasChat) return state;
  if (state?.consentRequired) {
    throw new GeminiDomError(
      'consent-required',
      'Google shows a consent/cookie screen. Accept it once in the dedicated Gemini Chrome window, then retry.',
      { stage: 'consent', url: state?.url }
    );
  }
  throw new GeminiDomError(
    'app-not-ready',
    'The Gemini web app did not render its model picker and composer. The page may still be loading or the UI may have changed.',
    { stage: 'app', url: state?.url }
  );
}

async function ensureGeminiPage(cdp, { lang = 'ru' } = {}) {
  const state = await readPageState(cdp).catch(() => null);
  if (state?.loginRequired) throw loginRequiredError({ stage: 'login', url: state.url });
  if (state?.hasChat) return;
  if (!state || !String(state.url ?? '').startsWith(`https://${GEMINI_HOST}/`)) {
    await cdp.call('Page.navigate', { url: buildGeminiUrl(lang) });
    await delay(300);
  }
  await ensureChatPage(cdp);
}

async function readMenuSnapshot(cdp) {
  return evaluate(cdp, menuSnapshotExpression());
}

async function openModelMenu(cdp) {
  let snapshot = await readMenuSnapshot(cdp);
  let clicked = false;
  let lastClick = 0;
  if (!Array.isArray(snapshot?.items) || snapshot.items.length === 0) {
    const result = await evaluate(cdp, clickModelButtonExpression());
    if (!result?.found) {
      throw new GeminiDomError(
        'model-menu-button',
        'The Gemini model picker button was not found. The UI may have changed, or the page is not the Gemini app.',
        {}
      );
    }
    clicked = true;
    lastClick = Date.now();
  }

  const deadline = Date.now() + MENU_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await delay(150);
    snapshot = await readMenuSnapshot(cdp);
    if (Array.isArray(snapshot?.items) && snapshot.items.length > 0) return snapshot;

    // The click can be swallowed while the overlay is still closing. Retry
    // only after a generous wait so a slow-opening menu is not toggled shut.
    if (Date.now() - lastClick > 1200) {
      const retry = await evaluate(cdp, clickModelButtonExpression());
      if (retry?.found) {
        clicked = true;
        lastClick = Date.now();
      }
    }
  }

  if (clicked) {
    const state = await readPageState(cdp).catch(() => null);
    if (state?.loginRequired) throw loginRequiredError({ stage: 'login', url: state.url });
    if (state?.consentRequired) {
      throw new GeminiDomError(
        'consent-required',
        'Google shows a consent/cookie screen; the model menu cannot open until it is accepted once in the visible Gemini window.',
        { stage: 'consent', url: state?.url }
      );
    }
  }
  throw new GeminiDomError(
    'model-menu',
    `The Gemini model menu did not open within ${MENU_TIMEOUT_MS} ms. The UI may have changed.`,
    { timeoutMs: MENU_TIMEOUT_MS }
  );
}

async function closeModelMenu(cdp) {
  try {
    await pressKey(cdp, 'Escape');
    const deadline = Date.now() + MENU_CLOSE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const snapshot = await readMenuSnapshot(cdp);
      if (!Array.isArray(snapshot?.items) || snapshot.items.length === 0) {
        // Let the overlay closing animation finish before the next open.
        await delay(300);
        return;
      }
      await delay(100);
    }
  } catch {
    // Best effort: a menu left open does not invalidate a successful action.
  }
}

/**
 * Open the model menu and expand the Glic "Уровень рассуждений" row if the
 * level radios are not yet visible. The expansion is a UI section row, not a
 * model selection; it is safe to click only when no level options are present.
 */
async function openMenuWithReasoning(cdp) {
  let snapshot = await openModelMenu(cdp);
  let levels = extractReasoningLevels(snapshot);
  if (levels.present) return { snapshot, levels };

  const expanded = await evaluate(cdp, expandReasoningSectionExpression()).catch(() => null);
  if (!expanded?.found) return { snapshot, levels };

  await delay(400);
  snapshot = await readMenuSnapshot(cdp);
  let reopened = false;
  if (!Array.isArray(snapshot?.items) || snapshot.items.length === 0) {
    snapshot = await openModelMenu(cdp);
    reopened = true;
  }
  levels = extractReasoningLevels(snapshot);

  if (!levels.present && reopened) {
    const again = await evaluate(cdp, expandReasoningSectionExpression()).catch(() => null);
    if (again?.found) {
      await delay(300);
      snapshot = await readMenuSnapshot(cdp);
      levels = extractReasoningLevels(snapshot);
    }
  }
  return { snapshot, levels };
}

function modelKeyOf(model) {
  return normalizeModel(model?.model) ?? normalizeModel(model?.label);
}

function availableLabels(models) {
  const labels = models.map((model) => model.label).filter(Boolean);
  return labels.length ? labels.join(', ') : 'none';
}

function findRawModelItem(snapshot, requested) {
  for (const item of snapshot?.items ?? []) {
    const parsed = modelItemFromText(item.text);
    if (parsed.key === requested) return item;
  }
  return null;
}

function checkedModelKey(snapshot) {
  for (const item of snapshot?.items ?? []) {
    if (String(item.ariaChecked ?? '').toLowerCase() !== 'true') continue;
    const key = modelItemFromText(item.text).key;
    if (key) return key;
  }
  return null;
}

async function readMenuModelState(cdp) {
  const snapshot = await readMenuSnapshot(cdp);
  const buttonKey = modelKeyFromText(`${snapshot?.button?.text ?? ''} ${snapshot?.button?.ariaLabel ?? ''}`);
  return { snapshot, buttonKey, checkedKey: checkedModelKey(snapshot) };
}

async function waitForSelection(cdp, requested, timeoutMs = VERIFY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await readMenuModelState(cdp);
    if (last.checkedKey === requested || last.buttonKey === requested) {
      return { ok: true, state: last };
    }
    await delay(250);
  }
  return { ok: false, state: last };
}

async function mouseClickMenuItem(cdp, item) {
  const rect = await evaluate(cdp, menuItemRectExpression(item.text, item.modeId));
  if (!rect?.found) return false;
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  return true;
}

/* -------------------------------------------------------------------------- */
/* openGemini / close                                                         */
/* -------------------------------------------------------------------------- */

function resolveChromePath(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.CHROME_PATH,
    ...DEFAULT_CHROME_PATHS,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : null
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new GeminiDomError(
    'chrome-not-found',
    `Chrome not found. Set CHROME_PATH, pass chromePath, or install Chrome in a default location. Tried: ${candidates.join('; ')}`,
    { tried: candidates }
  );
}

async function detectEndpoint(endpoint, port) {
  try {
    const version = await waitForHttp(`${endpoint}/json/version`, REUSE_TIMEOUT_MS);
    if (!version?.webSocketDebuggerUrl) {
      throw new GeminiDomError(
        'cdp-unreachable',
        `Port ${port} is occupied but does not look like a Chrome DevTools endpoint.`,
        { port }
      );
    }
    return version;
  } catch (error) {
    if (error instanceof GeminiError) throw error;
    return null;
  }
}

/**
 * Opt the target into the Glic side-panel UI. This must run before
 * Page.navigate so the initial Gemini document request carries the headers.
 * The narrow viewport is what makes Google render the side-panel layout.
 *
 * Network.setExtraHTTPHeaders is target-wide, so leaving it on would also add
 * X-Glic to gstatic/clients6 requests and break their CORS preflights. Clear
 * the headers as soon as the Gemini document request is observed; the document
 * keeps the Glic variant, subresources stay CORS-clean.
 * Header values stay internal and never appear in errors or logs.
 */
function installGlicHeaderScope(cdp, url) {
  const origin = new URL(url).origin;
  let disposed = false;
  let timer = null;

  const clear = () => {
    if (disposed) return;
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    cdp.ws.removeEventListener('message', onMessage);
    cdp.call('Network.setExtraHTTPHeaders', { headers: {} }).catch(() => {});
  };

  const onMessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.method !== 'Network.requestWillBeSent') return;
    const params = message.params ?? {};
    if (params.type !== 'Document') return;
    const requestUrl = String(params.request?.url ?? '');
    if (!requestUrl.startsWith(`${origin}/`)) return;
    clear();
  };

  cdp.ws.addEventListener('message', onMessage);
  timer = setTimeout(clear, 1000);
  if (timer.unref) timer.unref();
  return clear;
}

async function prepareGlicTarget(cdp, version, url) {
  await withTimeout(
    cdp.call('Emulation.setDeviceMetricsOverride', {
      width: GLIC_VIEWPORT.width,
      height: GLIC_VIEWPORT.height,
      deviceScaleFactor: 1,
      mobile: false
    }),
    EVALUATE_TIMEOUT_MS,
    'Emulation.setDeviceMetricsOverride timed out'
  );
  await withTimeout(cdp.call('Network.enable'), EVALUATE_TIMEOUT_MS, 'Network.enable timed out');
  await withTimeout(
    cdp.call('Network.setExtraHTTPHeaders', { headers: glicHeaders(version) }),
    EVALUATE_TIMEOUT_MS,
    'Network.setExtraHTTPHeaders timed out'
  );
  return installGlicHeaderScope(cdp, url);
}

/**
 * Public seam for the mode switch: no CDP calls at all when glic is false.
 * Tests use a fake CDP to assert the headers/viewport are Glic-only.
 */
export async function configureGlicTarget(cdp, version, url, { glic = true } = {}) {
  if (!glic) return null;
  return prepareGlicTarget(cdp, version, url);
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    const finish = (exited) => {
      if (timer) clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

async function closeSpawnedBrowser(version, child) {
  if (version?.webSocketDebuggerUrl) {
    const cdp = new CdpClient(version.webSocketDebuggerUrl);
    try {
      await withTimeout(cdp.ready(), CONNECT_TIMEOUT_MS, 'CDP connect timed out');
      await withTimeout(cdp.call('Browser.close'), CLOSE_TIMEOUT_MS, 'Browser.close timed out');
    } catch {
      // Fall through to the PID check below.
    } finally {
      cdp.close();
    }
  }
  if (!child) return;
  const exited = await waitForExit(child, CLOSE_TIMEOUT_MS);
  if (!exited) {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }
}

async function closeTargetByVersion(version, targetId) {
  if (!targetId || !version?.webSocketDebuggerUrl) return;
  const cdp = new CdpClient(version.webSocketDebuggerUrl);
  try {
    await withTimeout(cdp.ready(), CONNECT_TIMEOUT_MS, 'CDP connect timed out');
    await withTimeout(
      cdp.call('Target.closeTarget', { targetId }),
      CLOSE_TIMEOUT_MS,
      'Target.closeTarget timed out'
    );
  } catch {
    // Best effort; never close a reused owner browser.
  } finally {
    cdp.close();
  }
}

/**
 * Bring the target's tab/window to the foreground and verify it is visible and
 * focused. Page.bringToFront alone leaves a restored/occluded tab hidden; the
 * browser-level Target.activateTarget is what makes document.visibilityState
 * "visible". Throws a typed background-tab error after the retry budget.
 */
export async function activateGeminiTarget(cdp, options = {}) {
  const targetId = options.targetId ?? cdp?.geminiTargetId ?? null;
  const browserWebSocketUrl = options.browserWebSocketUrl ?? cdp?.geminiBrowserWs ?? null;
  const retries = Number.isInteger(options.retries) ? options.retries : 1;
  const browserFactory = options.browserFactory ?? ((url) => new CdpClient(url));
  let last = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    await cdp.call('Page.bringToFront').catch(() => {});
    // Keep document.visibilityState === "visible" and document.hasFocus() === true
    // even when Chrome is occluded or the workstation screen is locked.
    await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

    if (targetId && browserWebSocketUrl) {
      let browser = null;
      try {
        browser = browserFactory(browserWebSocketUrl);
        await withTimeout(browser.ready(), CONNECT_TIMEOUT_MS, 'Browser CDP connect timed out');
        await withTimeout(
          browser.call('Target.activateTarget', { targetId }),
          EVALUATE_TIMEOUT_MS,
          'Target.activateTarget timed out'
        );
      } catch {
        // Best effort; the visibility/focus check below decides.
      } finally {
        if (browser) browser.close();
      }
    }

    await delay(250);
    last = await evaluate(cdp, geminiActivationExpression()).catch(() => null);
    if (last?.visibility === 'visible' && last?.hasFocus === true) return last;
    await delay(150);
  }

  throw new GeminiDomError(
    'background-tab',
    'The Gemini tab is still in the background: document.visibilityState is not "visible" or the page has no focus. Bring the Gemini Chrome window to the front or close a Chrome profile/sync dialog, then retry. The CLI never accepts Chrome sign-in or sync on your behalf.',
    {
      targetId: targetId ?? null,
      visibilityState: last?.visibility ?? null,
      hasFocus: last?.hasFocus ?? null,
      activeTag: last?.activeTag ?? null
    }
  );
}

/**
 * Start or reuse a Chrome endpoint and open a Gemini tab.
 *
 * Reuses a Chrome already listening on `port` (never closes that browser) and
 * creates a fresh tab for the work. Otherwise launches Chrome with the dedicated
 * profile. The returned `close()` detaches CDP and closes only what this call
 * started (or the tab it created); `keepOpen` keeps the window for manual sign-in.
 *
 * @returns {Promise<{cdp: CdpClient, targetId: string|null, browserStarted: boolean,
 *   port: number, url: string, glic: boolean, status: string, warnings: string[], close: Function}>}
 */
export async function openGemini({
  port = DEFAULT_GEMINI_PORT,
  profileDir = DEFAULT_GEMINI_PROFILE_DIR,
  headless = false,
  keepOpen = false,
  glic = DEFAULT_GEMINI_GLIC,
  chromePath,
  lang = 'ru'
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid CDP port: ${port}`);
  }
  if (typeof profileDir !== 'string' || !profileDir.trim()) {
    throw new TypeError('profileDir must be a non-empty string');
  }

  const endpoint = `http://127.0.0.1:${port}`;
  const pageUrl = buildGeminiUrl(lang);
  let child = null;
  let browserStarted = false;
  let version = null;
  let pageCdp = null;
  let target = null;
  let createdTarget = false;
  let executable = null;
  let clearGlicHeaders = null;
  let closed = false;
  let closePromise = null;

  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (closed) return;
      closed = true;
      if (clearGlicHeaders) {
        clearGlicHeaders();
        clearGlicHeaders = null;
      }
      if (pageCdp) {
        pageCdp.close();
        pageCdp = null;
      }
      if (browserStarted) {
        if (keepOpen) {
          if (child) {
            try {
              child.unref();
            } catch {
              // ignore
            }
          }
          return;
        }
        await closeSpawnedBrowser(version, child);
        return;
      }
      if (createdTarget && !keepOpen) await closeTargetByVersion(version, target?.id);
    })();
    return closePromise;
  };

  try {
    version = await detectEndpoint(endpoint, port);

    if (!version) {
      executable = resolveChromePath(chromePath);
      const resolvedProfile = path.resolve(profileDir);
      fs.mkdirSync(resolvedProfile, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(resolvedProfile, 0o700);
      } catch {
        // Windows may not support POSIX modes.
      }
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${resolvedProfile}`,
        '--no-first-run',
        '--no-default-browser-check',
        `--window-size=${DEFAULT_WINDOW_SIZE}`,
        'about:blank'
      ];
      if (headless) args.unshift('--headless=new');
      let spawnError = null;
      child = spawn(executable, args, { stdio: 'ignore', detached: keepOpen });
      child.once('error', (error) => {
        spawnError = error;
      });
      browserStarted = true;
      try {
        version = await waitForHttp(`${endpoint}/json/version`, STARTUP_TIMEOUT_MS);
      } catch {
        throw new GeminiDomError(
          'cdp-unreachable',
          `Chrome did not expose CDP on port ${port}. The port may be busy, the profile may be locked by another Chrome, or the launch failed.`,
          { port, profileDir: resolvedProfile, spawnError: spawnError?.message ?? null }
        );
      }
      if (!version?.webSocketDebuggerUrl) {
        throw new GeminiDomError(
          'cdp-unreachable',
          `Chrome on port ${port} did not return a DevTools WebSocket URL.`,
          { port }
        );
      }
    }

    // Always open a fresh target. The launched/copied profile can restore
    // hidden about:blank or Gemini tabs; reusing one leaves it in the
    // background and the editor never accepts input.
    try {
      // Open a blank target first so Glic headers (when enabled) are applied
      // before the Gemini document request.
      target = await createTarget(port, 'about:blank');
      createdTarget = true;
    } catch (error) {
      throw new GeminiDomError(
        'cdp-unreachable',
        `Could not open a blank Chrome tab over CDP: ${error.message}`,
        { port }
      );
    }
    if (!target?.webSocketDebuggerUrl) {
      throw new GeminiDomError(
        'cdp-unreachable',
        'The new Chrome tab did not return a DevTools WebSocket URL.',
        { port }
      );
    }

    pageCdp = new CdpClient(target.webSocketDebuggerUrl);
    await withTimeout(pageCdp.ready(), CONNECT_TIMEOUT_MS, 'Timed out connecting to the Gemini tab');
    pageCdp.geminiTargetId = target.id ?? null;
    pageCdp.geminiBrowserWs = version?.webSocketDebuggerUrl ?? null;

    // Glic mode is opt-in: only then set the side-panel viewport and X-Glic
    // headers. Normal mode uses the regular Gemini web app and chat channel.
    if (glic) {
      clearGlicHeaders = await configureGlicTarget(pageCdp, version, pageUrl);
    }
    await pageCdp.call('Page.navigate', { url: pageUrl });
    await delay(200);
    await withTimeout(pageCdp.call('Runtime.enable'), EVALUATE_TIMEOUT_MS, 'Runtime.enable timed out');

    // Page.bringToFront alone is not enough for a launched/occluded window;
    // browser-level Target.activateTarget makes visibilityState "visible".
    await activateGeminiTarget(pageCdp, { retries: 1 });

    const state = await waitForChatPage(pageCdp, PAGE_TIMEOUT_MS);
    await activateGeminiTarget(pageCdp, { retries: 1 });
    let status = 'ready';
    const warnings = [];
    if (state?.loginRequired && !state?.hasChat) {
      status = 'login-required';
      warnings.push('Google sign-in is required. Sign in once in this Chrome window; the CLI never reads or exports cookies.');
    } else if (state?.consentRequired && !state?.hasChat) {
      status = 'consent-required';
      warnings.push('Accept the Google consent/cookie screen once in this Chrome window, then retry.');
    } else if (!state?.hasChat) {
      throw new GeminiDomError(
        'app-not-ready',
        'The Gemini web app did not render its model picker and composer. The page may still be loading or the UI may have changed.',
        { stage: 'app', url: state?.url ?? pageUrl }
      );
    } else {
      if (state?.loginRequired) {
        warnings.push('Google reports a sign-in requirement; signed-in-only models may stay locked.');
      }
      if (state?.consentRequired) {
        warnings.push('Google shows a consent/cookie screen; accept it once in this window if actions fail.');
      }
    }
    if (headless) warnings.push('Headless Chrome can be blocked by Google; a visible window is the supported mode.');

    return {
      cdp: pageCdp,
      targetId: target.id ?? null,
      browserStarted,
      port,
      url: redactGeminiUrl(state?.url ?? pageUrl),
      glic: Boolean(glic),
      status,
      warnings,
      chromePath: executable,
      close
    };
  } catch (error) {
    try {
      await close();
    } catch {
      // Cleanup is best effort; never mask the original error.
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Models                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * List the model rows in the open picker. Works anonymously: all rows are
 * visible, but only Auto is enabled without a signed-in, entitled account.
 */
export async function listModels({ cdp, glic = DEFAULT_GEMINI_GLIC } = {}) {
  assertCdp(cdp);
  await ensureChatPage(cdp);
  const snapshot = glic ? (await openMenuWithReasoning(cdp)).snapshot : await openModelMenu(cdp);
  try {
    const models = modelsFromMenuSnapshot(snapshot);
    // Normal mode is the chat surface: report only usable models. Locked/upsell
    // rows (e.g. Carbon) are diagnostics, shown in Glic mode.
    return glic ? models : models.filter((model) => model.enabled);
  } finally {
    await closeModelMenu(cdp);
  }
}

/**
 * Select a model by alias/label/model name and verify the picker actually
 * changed. Disabled (locked) rows and unknown aliases raise typed errors that
 * list the available choices; the CLI never silently falls back to Auto.
 */
export async function selectModel({ cdp, model = 'auto' } = {}) {
  assertCdp(cdp);
  await ensureChatPage(cdp);

  const requested = normalizeModel(model);
  if (!requested) {
    const models = await listModels({ cdp });
    throw new GeminiModelUnavailableError(
      `Unknown Gemini model "${String(model ?? '')}". Available: ${availableLabels(models)}.`,
      { requested: String(model ?? ''), available: models.map((item) => item.label) }
    );
  }

  const snapshot = await openModelMenu(cdp);
  let models = modelsFromMenuSnapshot(snapshot);
  const target = models.find((item) => modelKeyOf(item) === requested);
  if (!target) {
    await closeModelMenu(cdp);
    throw new GeminiModelUnavailableError(
      `Model "${requested}" is not offered by this Gemini UI. Available: ${availableLabels(models)}.`,
      { requested, available: models.map((item) => item.label) }
    );
  }

  const available = models.map((item) => ({ ...item, checked: modelKeyOf(item) === requested }));

  if (target.checked) {
    await closeModelMenu(cdp);
    return { selected: requested, available, changed: false };
  }

  if (!target.enabled) {
    await closeModelMenu(cdp);
    throw new GeminiModelUnavailableError(
      `Model "${target.label}" is locked in this profile. Available: ${availableLabels(models)}. Sign in to a Google account with Gemini access in the dedicated Chrome window and retry.`,
      { requested, available: models.map((item) => item.label), locked: true }
    );
  }

  const raw = findRawModelItem(snapshot, requested);
  if (!raw) {
    await closeModelMenu(cdp);
    throw new GeminiModelUnavailableError(
      `Model "${requested}" disappeared from the picker before it could be selected. Available: ${availableLabels(models)}.`,
      { requested, available: models.map((item) => item.label) }
    );
  }

  const click = await evaluate(cdp, clickMenuItemExpression(raw.text, raw.modeId));
  if (click?.clicked) await delay(300);
  let verified = click?.clicked ? await waitForSelection(cdp, requested) : { ok: false };

  if (!verified.ok) {
    // The menu usually closes on selection, so reopen it and trust aria-checked.
    const reopened = await openModelMenu(cdp);
    if (checkedModelKey(reopened) === requested) {
      verified = { ok: true };
    } else {
      // Reopen and use a real mouse click: some Angular rows ignore synthetic clicks.
      const retryItem = findRawModelItem(reopened, requested);
      if (retryItem) {
        const clicked = await mouseClickMenuItem(cdp, retryItem);
        if (clicked) verified = await waitForSelection(cdp, requested);
      }
    }
    models = modelsFromMenuSnapshot(reopened);
  }

  if (!verified.ok) {
    // One last authoritative read: the checked row after any click.
    const finalSnapshot = await openModelMenu(cdp);
    if (checkedModelKey(finalSnapshot) === requested) verified = { ok: true };
    models = modelsFromMenuSnapshot(finalSnapshot);
  }

  await closeModelMenu(cdp);
  if (!verified.ok) {
    throw new GeminiDomError(
      'model-verify',
      `Clicked the "${target.label}" row, but the Gemini model picker did not change. The click may have been ignored or the UI moved.`,
      { requested, expected: target.label }
    );
  }

  return { selected: requested, available, changed: true };
}

/* -------------------------------------------------------------------------- */
/* Reasoning                                                                  */
/* -------------------------------------------------------------------------- */

async function waitForReasoningLevel(cdp, level, timeoutMs = VERIFY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let reasoning = null;
  while (Date.now() < deadline) {
    let snapshot = null;
    try {
      snapshot = await readMenuSnapshot(cdp);
    } catch {
      snapshot = null;
    }
    if (snapshot) {
      reasoning = extractReasoningLevels(snapshot);
      if (reasoning.present && reasoning.level === level) return { ok: true, reasoning };
    }
    if (!reasoning?.present) {
      const opened = await openMenuWithReasoning(cdp).catch(() => null);
      if (opened) {
        reasoning = opened.levels;
        if (reasoning?.present && reasoning.level === level) return { ok: true, reasoning };
      }
    }
    await delay(250);
  }
  return { ok: false, reasoning };
}

async function waitForReasoningSwitch(cdp, enabled, timeoutMs = VERIFY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  while (Date.now() < deadline) {
    let snapshot = null;
    try {
      snapshot = await readMenuSnapshot(cdp);
    } catch {
      snapshot = null;
    }
    if (!snapshot || !Array.isArray(snapshot.items) || snapshot.items.length === 0) {
      try {
        snapshot = await openModelMenu(cdp);
      } catch {
        snapshot = null;
      }
    }
    if (snapshot) {
      state = extractReasoningState(snapshot.reasoning);
      if (state.present && state.enabled === enabled && !state.disabled) {
        return { ok: true, state };
      }
    }
    await delay(250);
  }
  return { ok: false, state };
}

/**
 * Apply a reasoning level. Glic level radios are preferred; the older binary
 * [role="switch"] UI is kept as a fallback. The result is only returned after
 * the checked state or switch state was verified.
 */
async function applyReasoningLevel(cdp, requested, { optional = false } = {}) {
  const level = normalizeReasoningLevel(requested);
  if (!level) {
    throw new GeminiReasoningUnavailableError(
      `Unknown reasoning level "${String(requested ?? '')}". Available: low, medium, high.`,
      { requested: String(requested ?? ''), available: [...REASONING_LEVELS] }
    );
  }

  const { snapshot, levels } = await openMenuWithReasoning(cdp);

  if (levels.present) {
    try {
      const target = levels.options.find((option) => option.level === level);
      if (!target) {
        throw new GeminiReasoningUnavailableError(
          `Reasoning level "${level}" is not offered in this Gemini UI. Available: ${levels.options
            .map((option) => option.level)
            .join(', ')}.`,
          { requested: level, available: levels.options.map((option) => option.level) }
        );
      }
      if (!target.enabled) {
        throw new GeminiReasoningUnavailableError(
          `Reasoning level "${target.label}" is disabled in this profile.`,
          { requested: level, disabled: true }
        );
      }
      if (target.checked) {
        return {
          present: true,
          level,
          enabled: level !== 'low',
          changed: false,
          kind: 'levels',
          options: levels.options
        };
      }

      const click = await evaluate(cdp, clickReasoningLevelExpression(level));
      if (!click?.found) {
        throw new GeminiDomError(
          'reasoning-click',
          'The reasoning level row disappeared before it could be clicked.',
          { requested: level }
        );
      }
      const verified = await waitForReasoningLevel(cdp, level);
      if (!verified.ok) {
        throw new GeminiDomError(
          'reasoning-verify',
          `Clicked the "${target.label}" reasoning level, but the menu did not report it as checked.`,
          { requested: level, current: verified.reasoning?.level ?? null }
        );
      }
      return {
        present: true,
        level,
        enabled: level !== 'low',
        changed: true,
        kind: 'levels',
        options: verified.reasoning?.options ?? levels.options
      };
    } finally {
      await closeModelMenu(cdp);
    }
  }

  // Older binary switch UI.
  try {
    const state = extractReasoningState(snapshot.reasoning);
    if (!state.present) {
      if (level === 'low' || optional) {
        return { present: false, level: null, enabled: false, changed: false, kind: null };
      }
      throw new GeminiReasoningUnavailableError(
        'No reasoning level or switch is present in the Gemini model menu. Sign in to an entitled account, then retry.',
        { requested: level }
      );
    }
    if (level === 'medium') {
      throw new GeminiReasoningUnavailableError(
        'This Gemini UI exposes a binary reasoning switch, not levels. Use low or high.',
        { requested: level, kind: 'switch' }
      );
    }

    const desired = level === 'high';
    if (state.disabled && state.enabled !== desired) {
      throw new GeminiReasoningUnavailableError(
        'The reasoning switch is disabled for this profile/model.',
        { requested: level, disabled: true, current: state.enabled }
      );
    }
    if (state.enabled === desired) {
      return { present: true, level, enabled: desired, changed: false, kind: 'switch', label: state.label };
    }

    const click = await evaluate(cdp, clickReasoningExpression());
    if (!click?.found) {
      throw new GeminiDomError(
        'reasoning-click',
        'The reasoning switch disappeared before it could be clicked.',
        { requested: level }
      );
    }
    const verified = await waitForReasoningSwitch(cdp, desired);
    if (!verified.ok) {
      throw new GeminiDomError(
        'reasoning-verify',
        `Toggled the reasoning switch, but it did not become ${desired ? 'enabled' : 'disabled'}. The UI may have changed.`,
        { requested: level, current: verified.state?.enabled ?? null }
      );
    }
    return {
      present: true,
      level,
      enabled: desired,
      changed: true,
      kind: 'switch',
      label: verified.state?.label ?? state.label
    };
  } finally {
    await closeModelMenu(cdp);
  }
}

/**
 * Set the Glic reasoning level (low|medium|high; booleans true->high,
 * false->low). Falls back to the older binary switch UI. Throws a typed error
 * when the level/switch is absent or disabled; never guesses.
 */
export async function setReasoning({ cdp, level, enabled } = {}) {
  assertCdp(cdp);
  await ensureChatPage(cdp);
  const requested = level !== undefined ? level : enabled !== undefined ? enabled : true;
  const normalized = normalizeReasoningLevel(requested);
  if (!normalized) {
    throw new GeminiReasoningUnavailableError(
      `Unknown reasoning level "${String(requested ?? '')}". Available: low, medium, high.`,
      { requested: String(requested ?? ''), available: [...REASONING_LEVELS] }
    );
  }
  const result = await applyReasoningLevel(cdp, normalized);
  return {
    present: result.present,
    enabled: result.enabled,
    level: result.level,
    changed: result.changed,
    kind: result.kind
  };
}

/**
 * List the reasoning control: Glic level radios (low/medium/high) or the older
 * binary switch, or {present:false} when the profile has no reasoning UI.
 */
export async function listReasoning({ cdp, glic = DEFAULT_GEMINI_GLIC } = {}) {
  assertCdp(cdp);
  await ensureChatPage(cdp);
  // Reasoning levels are a Glic-only surface; normal mode reports absent.
  if (!glic) return emptyReasoning();
  const { snapshot } = await openMenuWithReasoning(cdp);
  try {
    return extractReasoning(snapshot);
  } finally {
    await closeModelMenu(cdp);
  }
}

/** One menu read for both models and reasoning (avoids two overlay opens). */
export async function listGeminiMenu({ cdp, glic = DEFAULT_GEMINI_GLIC } = {}) {
  assertCdp(cdp);
  await ensureChatPage(cdp);
  const snapshot = glic ? (await openMenuWithReasoning(cdp)).snapshot : await openModelMenu(cdp);
  try {
    const models = modelsFromMenuSnapshot(snapshot);
    return {
      models: glic ? models : models.filter((model) => model.enabled),
      reasoning: glic ? extractReasoning(snapshot) : emptyReasoning()
    };
  } finally {
    await closeModelMenu(cdp);
  }
}

/* -------------------------------------------------------------------------- */
/* Ask                                                                        */
/* -------------------------------------------------------------------------- */

async function readComposer(cdp) {
  return evaluate(cdp, composerSnapshotExpression());
}

async function composerCleared(cdp) {
  const composer = await readComposer(cdp).catch(() => null);
  return Boolean(composer?.found && !collapseText(composer.text));
}

async function readUserQueries(cdp) {
  return evaluate(cdp, userQuerySnapshotExpression());
}

async function readAnswerSnapshot(cdp, { includeHtml = false } = {}) {
  return evaluate(cdp, answerSnapshotExpression({ includeHtml }));
}

/** Wait briefly for a previous stream to stop so the baseline is not moving. */
async function waitForAnswerIdle(cdp, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await readAnswerSnapshot(cdp).catch(() => null);
    if (!snapshot?.busy) return snapshot;
    await delay(300);
  }
  return snapshot;
}

function composerHasPrompt(composerText, prompt) {
  const haystack = collapseText(composerText).toLowerCase();
  const needle = collapseText(prompt).toLowerCase().slice(0, 32);
  return Boolean(needle) && haystack.includes(needle);
}

/**
 * Bring the tab forward, focus the composer and wait until it is editable,
 * visible, focused and the page reports focus. A launched Chrome window can be
 * occluded; without this the editor accepts DOM text but Enter/Send do nothing.
 */
async function waitForComposerReady(cdp, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let escaped = false;

  // Throws background-tab if the window/tab cannot be made visible+focused.
  await activateGeminiTarget(cdp, { retries: 1 });

  while (Date.now() < deadline) {
    await evaluate(cdp, focusComposerExpression()).catch(() => null);
    last = await evaluate(cdp, composerReadinessExpression()).catch(() => null);
    if (last && isComposerReady(last)) return last;

    if (!escaped && last && last.hasFocus === false) {
      // Escape only dismisses non-account overlays; never accept sign-in/sync.
      escaped = true;
      await pressKey(cdp, 'Escape').catch(() => {});
      await activateGeminiTarget(cdp, { retries: 0 }).catch(() => null);
    }
    await delay(200);
  }

  throw new GeminiDomError(
    'composer-not-ready',
    'The Gemini composer did not become focused/ready. A Chrome profile/sync dialog or another window may be blocking the tab. Resolve it manually; the CLI never accepts Chrome sign-in or sync on your behalf.',
    {
      stage: 'composer',
      found: last?.found ?? false,
      editable: last?.editable ?? false,
      visible: last?.visible ?? false,
      focused: last?.focused ?? false,
      hasFocus: last?.hasFocus ?? false,
      activeTag: last?.activeTag ?? '',
      visibility: last?.visibility ?? ''
    }
  );
}

async function waitForSendControl(cdp, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    last = await evaluate(cdp, sendButtonCandidatesExpression()).catch(() => []);
    const button = pickSendButton(last);
    if (button) return { button, candidates: last };
    await delay(150);
  }
  return { button: null, candidates: last };
}

/**
 * Submit with a trusted CDP mouse click at the send button. Falls back to the
 * synthetic DOM click only when no button geometry exists.
 */
export async function submitViaSendControl(cdp) {
  const { button, candidates } = await waitForSendControl(cdp, 2000);
  if (button) {
    const rect = {
      x: button.x,
      y: button.y,
      width: button.width,
      height: button.height
    };
    const clicked = await dispatchTrustedClick(cdp, {
      x: button.x + button.width / 2,
      y: button.y + button.height / 2
    }).catch(() => false);
    if (clicked) {
      return {
        clicked: true,
        method: 'mouse',
        selector: button.selector ?? null,
        rect,
        candidates: candidates.length
      };
    }
  }

  const dom = await evaluate(cdp, clickSendButtonExpression()).catch(() => null);
  return {
    clicked: Boolean(dom?.clicked),
    method: dom?.clicked ? 'dom' : null,
    selector: dom?.selector ?? null,
    rect: null,
    candidates: candidates.length
  };
}

async function typePrompt(cdp, prompt) {
  await waitForComposerReady(cdp);

  await pressKey(cdp, 'KeyA', { modifiers: 2 });
  await pressKey(cdp, 'Backspace');
  await delay(100);
  await cdp.call('Input.insertText', { text: prompt });
  await delay(200);

  let composer = await readComposer(cdp);
  if (!composer?.found) {
    throw new GeminiDomError('composer-missing', 'The Gemini composer disappeared after focusing it.', {});
  }
  if (!composerHasPrompt(composer.text, prompt)) {
    await evaluate(cdp, insertTextFallbackExpression(prompt));
    await delay(250);
    composer = await readComposer(cdp);
  }
  if (!composerHasPrompt(composer.text, prompt)) {
    throw new GeminiDomError(
      'composer-insert',
      'Could not type the prompt into the Gemini composer. The editor may have changed or blocked synthetic input.',
      { typedLength: prompt.length, composerLength: collapseText(composer?.text).length }
    );
  }

  // Let the editor model register the text and expose a send control.
  await waitForSendControl(cdp, 2500);
}

async function submitPrompt(cdp, { baselineUserQueries }) {
  await pressKey(cdp, 'Enter');
  await delay(300);
  // A cleared composer is an independent signal that the app accepted the prompt.
  if (await composerCleared(cdp)) return { sent: true, via: 'composer-cleared' };

  let last = null;
  let deadline = Date.now() + SUBMIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const state = await readAnswerSnapshot(cdp).catch(() => null);
    if (state?.loginRequired) throw loginRequiredError({ stage: 'submit', url: state.url });
    const queries = await readUserQueries(cdp).catch(() => null);
    last = queries;
    if (queries && queries.count > baselineUserQueries) return queries;
    if (await composerCleared(cdp)) return { sent: true, via: 'composer-cleared' };
    await delay(200);
  }

  // Enter did not submit (newline, focus, or a non-Enter build): trusted click.
  const send = await submitViaSendControl(cdp);
  if (send.clicked) {
    await delay(300);
    if (await composerCleared(cdp)) return { sent: true, via: 'send-button' };
    deadline = Date.now() + SUBMIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const state = await readAnswerSnapshot(cdp).catch(() => null);
      if (state?.loginRequired) throw loginRequiredError({ stage: 'submit', url: state.url });
      const queries = await readUserQueries(cdp).catch(() => null);
      last = queries;
      if (queries && queries.count > baselineUserQueries) return queries;
      if (await composerCleared(cdp)) return { sent: true, via: 'send-button' };
      await delay(200);
    }
  }

  const state = await readPageState(cdp).catch(() => null);
  if (state?.loginRequired) throw loginRequiredError({ stage: 'submit', url: state.url });
  const composer = await readComposer(cdp).catch(() => null);
  const diagnostics = await evaluate(cdp, submitDiagnosticsExpression()).catch(() => null);
  throw new GeminiDomError(
    'submit',
    'The prompt stayed in the composer: Gemini did not create a user query after Enter or a trusted Send click. Check the tab focus/visibility and any Chrome profile/sync dialog; diagnostics are included without the prompt text.',
    {
      targetId: cdp.geminiTargetId ?? null,
      queries: last === null ? null : Number(last.count ?? 0),
      sendClicked: Boolean(send?.clicked),
      sendMethod: send?.method ?? null,
      sendSelector: send?.selector ?? null,
      sendRect: send?.rect ?? null,
      sendCandidates: send?.candidates ?? 0,
      composerLength: collapseText(composer?.text).length,
      visibilityState: diagnostics?.visibility ?? null,
      hasFocus: diagnostics?.hasFocus ?? null,
      activeTag: diagnostics?.activeTag ?? null,
      dialogCount: diagnostics?.dialogCount ?? null,
      diagnostics
    }
  );
}

/**
 * Ask Gemini in the web app and return the latest answer as text/Markdown.
 *
 * The model and reasoning are applied before typing; the answer is accepted
 * once it stops streaming for STABLE_ANSWER_MS. Files are accepted in the
 * signature but not attached yet; the result reports that explicitly.
 *
 * @returns {Promise<{answer: string, model: string, modelLabel: string,
 *   reasoning: boolean, reasoningLevel: 'low'|'medium'|'high'|null, url: string,
 *   elapsedMs: number, via: 'dom', attachments?: object, warnings?: string[]}>}
 */
export async function askGemini(prompt, options = {}) {
  const {
    cdp,
    model = 'auto',
    reasoning = false,
    reasoningLevel,
    glic = DEFAULT_GEMINI_GLIC,
    timeoutMs = 120000,
    filePaths = [],
    lang = 'ru',
    withUiLock = null
  } = options;

  const text = String(prompt ?? '').trim();
  if (!text) throw new Error('Prompt is empty');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
  }

  const explicitLevel =
    reasoningLevel !== undefined && reasoningLevel !== null && reasoningLevel !== ''
      ? reasoningLevel
      : null;
  const requestedLevel = normalizeReasoningLevel(explicitLevel !== null ? explicitLevel : Boolean(reasoning));
  if (!requestedLevel) {
    throw new GeminiReasoningUnavailableError(
      `Unknown reasoning level "${String(explicitLevel ?? reasoning ?? '')}". Available: low, medium, high.`,
      { requested: String(explicitLevel ?? reasoning ?? ''), available: [...REASONING_LEVELS] }
    );
  }

  // Reasoning is a Glic-only surface; the normal web app has no level control.
  if (!glic && requestedLevel !== 'low') {
    throw new GeminiReasoningUnavailableError(
      'Reasoning levels require Glic mode (`glic: true`). This profile cannot use the Glic side panel, so use the normal Gemini web app without reasoning.',
      { requested: requestedLevel, glic: false }
    );
  }

  assertCdp(cdp);

  const started = Date.now();
  const files = Array.isArray(filePaths) ? filePaths.filter((item) => typeof item === 'string' && item.trim()) : [];
  const warnings = [];
  if (files.length) {
    warnings.push('File attachments are not supported by the Gemini DOM backend yet; the prompt was sent without files.');
  }

  const runForeground = typeof withUiLock === 'function' ? withUiLock : (fn) => fn();
  const { selection, effectiveLevel, baselineAnswer, baselineCount, baselineText } = await runForeground(async () => {
    await ensureGeminiPage(cdp, { lang });
    if (typeof withUiLock === 'function' && cdp?.geminiTargetId && cdp?.geminiBrowserWs) {
      await activateGeminiTarget(cdp, { retries: 1 });
    }

    const sel = await selectModel({ cdp, model });
    const reasoningResult = glic
      ? await applyReasoningLevel(cdp, requestedLevel)
      : { present: false, level: null, enabled: false, changed: false, kind: null };
    const level = reasoningResult.present ? reasoningResult.level : null;

    const baselineUserQueries = await readUserQueries(cdp);
    await waitForAnswerIdle(cdp);
    const baseAnswer = await readAnswerSnapshot(cdp);
    const baseCount = Number(baseAnswer?.count ?? 0);
    const baseText = String(baseAnswer?.text ?? '');

    await typePrompt(cdp, text);
    await submitPrompt(cdp, { baselineUserQueries: Number(baselineUserQueries?.count ?? 0) });
    return {
      selection: sel,
      effectiveLevel: level,
      baselineAnswer: baseAnswer,
      baselineCount: baseCount,
      baselineText: baseText
    };
  });

  const deadline = Date.now() + timeoutMs;
  let stability = { text: null, since: 0, stableMs: 0 };
  let seenNew = false;
  let lastSnapshot = null;
  let complete = false;
  let consecutiveErrors = 0;

  while (Date.now() < deadline) {
    let snapshot;
    try {
      snapshot = await readAnswerSnapshot(cdp);
      consecutiveErrors = 0;
    } catch (error) {
      if (/CDP (?:connection closed|WebSocket)|WebSocket is not open|Target closed/i.test(String(error?.message ?? ''))) {
        throw error;
      }
      // A navigation or a re-render can destroy the execution context once.
      consecutiveErrors += 1;
      if (consecutiveErrors >= 5) throw error;
      await delay(POLL_INTERVAL_MS);
      continue;
    }
    if (!snapshot) {
      await delay(POLL_INTERVAL_MS);
      continue;
    }
    lastSnapshot = snapshot;
    if (snapshot.loginRequired) throw loginRequiredError({ stage: 'answer', url: snapshot.url });
    if (glic && isGlicUnavailableText(snapshot.text)) {
      throw glicUnavailableError({ stage: 'chat', sawResponse: seenNew });
    }

    if (!seenNew) {
      const count = Number(snapshot.count ?? 0);
      const currentText = String(snapshot.text ?? '');
      if (count > baselineCount || (currentText && currentText !== baselineText)) {
        seenNew = true;
        stability = { text: null, since: 0, stableMs: 0 };
      }
    }

    if (seenNew) {
      stability = updateAnswerStability(stability, snapshot.text);
      if (
        isAnswerComplete({
          text: stability.text,
          stableMs: stability.stableMs,
          busy: snapshot.busy === true
        })
      ) {
        complete = true;
        break;
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(POLL_INTERVAL_MS, remaining));
  }

  if (!complete) {
    if (glic && !seenNew) {
      throw glicUnavailableError({
        stage: 'timeout',
        timeoutMs,
        elapsedMs: Date.now() - started,
        sawResponse: false
      });
    }
    throw new GeminiTimeoutError(
      `Gemini did not finish an answer within ${timeoutMs} ms.`,
      {
        url: lastSnapshot?.url ?? baselineAnswer?.url,
        timeoutMs,
        elapsedMs: Date.now() - started,
        sawResponse: seenNew
      }
    );
  }

  let finalSnapshot;
  try {
    finalSnapshot = await readAnswerSnapshot(cdp, { includeHtml: true });
  } catch (error) {
    throw new GeminiDomError(
      'read-failed',
      `Gemini produced an answer but the page could not be read: ${error.message}`,
      { url: lastSnapshot?.url ?? baselineAnswer?.url }
    );
  }
  if (!finalSnapshot) {
    throw new GeminiDomError(
      'read-failed',
      'Gemini produced an answer but the page returned no snapshot.',
      { url: lastSnapshot?.url ?? baselineAnswer?.url }
    );
  }
  if (finalSnapshot.loginRequired) throw loginRequiredError({ stage: 'answer', url: finalSnapshot.url });

  let answer = extractAnswerFromHtml(finalSnapshot.html, { prompt: text });
  if (!answer) answer = cleanAnswerText(finalSnapshot.text, { prompt: text });
  if (!answer) {
    throw new GeminiDomError(
      'empty-answer',
      'Gemini returned an empty answer; the markup may have changed or the prompt was refused.',
      { url: finalSnapshot.url }
    );
  }
  if (glic && isGlicUnavailableText(answer)) {
    throw glicUnavailableError({ stage: 'chat', sawResponse: true });
  }

  return {
    answer,
    model: selection.selected,
    modelLabel: MODEL_DISPLAY[selection.selected] ?? selection.selected,
    glic: Boolean(glic),
    reasoning: Boolean(effectiveLevel && effectiveLevel !== 'low'),
    reasoningLevel: effectiveLevel,
    url: redactGeminiUrl(finalSnapshot.url),
    elapsedMs: Date.now() - started,
    via: 'dom',
    ...(warnings.length ? { warnings } : {}),
    ...(files.length ? { attachments: { supported: false, requested: files.length } } : {})
  };
}
