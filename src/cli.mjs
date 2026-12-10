#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CookieJar } from './http.mjs';
import { ask, GoogleRefusedError } from './google.mjs';
import { auth } from './auth-chrome.mjs';
import { runAgent } from './agent.mjs';
import { runChat, CHAT_AUTH_HINT } from './chat.mjs';
import { askBrowser, BrowserError } from './browser.mjs';
import { openSession, followUp, SessionExpiredError } from './session.mjs';
import {
  DEFAULT_GEMINI_PORT,
  GeminiDomError,
  GeminiError,
  GeminiGlicUnavailableError,
  GeminiLoginRequiredError,
  GeminiModelUnavailableError,
  GeminiReasoningUnavailableError,
  GeminiTimeoutError,
  askGemini,
  listGeminiMenu,
  normalizeModel,
  openGemini
} from './gemini.mjs';

const DEFAULT_COOKIE_FILE = path.resolve('.gagent', 'cookies.json');
const NODE_REQUIRED_MAJOR = 22;
const COOKIE_AGE_WARN_DAYS = 7;
const DOCTOR_LIVE_PROMPT = 'Ответь одним словом: работает';
const DEFAULT_MAX_STEPS = 6;
const MIN_MAX_STEPS = 1;
const MAX_MAX_STEPS = 20;
const MAX_PORT = 65535;

function packageVersion() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    return JSON.parse(raw).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const VERSION = packageVersion();

export class UsageError extends Error {
  constructor(message, hint = '') {
    super(message);
    this.name = 'UsageError';
    this.hint = hint;
  }
}

function usage() {
  return `gagent — Google AI Mode CLI (test bench)

Usage:
  node src/cli.mjs auth [--wait 8000] [--keep-open]
  node src/cli.mjs ask "вопрос" [--json] [--cookies FILE] [--lang ru] [--timeout MS] [--browser] [--port 9444]
  node src/cli.mjs chat [--json] [--cookies FILE] [--lang ru] [--timeout MS]
  node src/cli.mjs agent "задача" [--yes] [--json] [--max-steps 6] [--cookies FILE] [--timeout MS]
  node src/cli.mjs gemini auth [--port 9666]
  node src/cli.mjs gemini models [--glic] [--json] [--port 9666]
  node src/cli.mjs gemini ask "вопрос" [--model auto|hydrogen|neon] [--json] [--timeout MS] [--port 9666]
  node src/cli.mjs gemini code "задача" [--yes] [--model neon] [--json] [--max-steps 6] [--timeout MS] [--port 9666]
  node src/cli.mjs doctor [--json] [--live] [--cookies FILE] [--lang ru] [--timeout MS]
  node src/cli.mjs --version

Commands:
  auth    Open a dedicated Chrome profile, load AI Mode and save Google cookies.
  ask     Ask AI Mode through the browserless HTTP flow and print the answer.
  chat    Interactive REPL; stateful AI Mode conversation with stateless fallback; no local tools.
  agent   Run a local tool-call loop: shell, read_file, write_file, list_dir, open_url.
  gemini  Gemini web app over CDP: auth (manual sign-in), models, ask, code. No AI Mode cookies.
  doctor  Check Node, cookies, Chrome, pwsh and .gagent locally; --live makes one ask call.

Chat commands:
  /new, /context, /json, /help, /exit

Notes:
  - Cookies are stored in .gagent/cookies.json and are gitignored.
  - agent side-effect tools (shell, write_file) require --yes; --max-steps is clamped to ${MIN_MAX_STEPS}..${MAX_MAX_STEPS}.
  - doctor does not contact Google unless --live is passed.
  - gemini uses a dedicated Chrome profile (.gagent/gemini-profile) and never reads or exports cookies.
  - --glic is diagnostic for 'gemini models' only; reasoning flags are rejected for chat (the dedicated 9555 profile has no Glic host). Normal chat models: Auto/Hydrogen/Neon.
  - auth --headless is experimental and usually blocked by Google (see README); the visible window is the supported path.
  - This is an unofficial client. Automated Google access can hit CAPTCHA/ToS limits.
`;
}

const BOOLEAN_FLAGS = new Map([
  ['--json', 'json'],
  ['--yes', 'yes'],
  ['--headless', 'headless'],
  ['--keep-open', 'keepOpen'],
  ['--live', 'live'],
  ['--version', 'version'],
  ['--help', 'help'],
  ['-h', 'help'],
  ['--browser', 'browser'],
  ['--glic', 'glic'],
  ['--reasoning', 'reasoning']
]);

function missingValue(flag, example) {
  return new UsageError(
    `Missing value for ${flag}`,
    `Pass a value, for example \`${example}\`. Run \`node src/cli.mjs --help\` for usage.`
  );
}

function readValue(argv, index, flag, example) {
  const value = argv[index + 1];
  if (value == null || value === '' || value.startsWith('-')) throw missingValue(flag, example);
  return value;
}

function readNumber(argv, index, flag, example) {
  const raw = readValue(argv, index, flag, example);
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new UsageError(
      `Invalid value for ${flag}: ${raw}`,
      'Expected a finite number. Run `node src/cli.mjs --help` for usage.'
    );
  }
  return value;
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (BOOLEAN_FLAGS.has(token)) {
      flags[BOOLEAN_FLAGS.get(token)] = true;
      continue;
    }

    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }

    switch (token) {
      case '--cookies':
        flags.cookies = readValue(argv, i, '--cookies', '--cookies .gagent/cookies.json');
        i += 1;
        break;
      case '--model':
        flags.model = readValue(argv, i, '--model', '--model auto|hydrogen|neon');
        i += 1;
        break;
      case '--reasoning-level':
        flags.reasoningLevel = readValue(argv, i, '--reasoning-level', '--reasoning-level low|medium|high');
        i += 1;
        break;
      case '--lang':
        flags.lang = readValue(argv, i, '--lang', '--lang ru');
        i += 1;
        break;
      case '--timeout': {
        const value = readNumber(argv, i, '--timeout', '--timeout 90000');
        if (value <= 0) {
          throw new UsageError(
            `Invalid value for --timeout: ${value}`,
            '--timeout must be a positive number of milliseconds.'
          );
        }
        flags.timeout = value;
        i += 1;
        break;
      }
      case '--wait': {
        const value = readNumber(argv, i, '--wait', '--wait 8000');
        if (value < 0) {
          throw new UsageError(`Invalid value for --wait: ${value}`, '--wait must be zero or more milliseconds.');
        }
        flags.wait = value;
        i += 1;
        break;
      }
      case '--max-steps': {
        const value = readNumber(argv, i, '--max-steps', '--max-steps 6');
        flags.maxSteps = Math.min(MAX_MAX_STEPS, Math.max(MIN_MAX_STEPS, Math.trunc(value)));
        i += 1;
        break;
      }
      case '--port': {
        const value = readNumber(argv, i, '--port', '--port 9444');
        if (!Number.isInteger(value) || value < 1 || value > MAX_PORT) {
          throw new UsageError(
            `Invalid value for --port: ${value}`,
            `--port must be an integer between 1 and ${MAX_PORT}.`
          );
        }
        flags.port = value;
        i += 1;
        break;
      }
      default:
        throw new UsageError(
          `Unknown flag: ${token}`,
          'Run `node src/cli.mjs --help` for usage. Use `--` to pass a literal value that begins with `--`.'
        );
    }
  }

  return { flags, positional };
}

/**
 * Pure CLI parser. `--help`/`-h` and `--version`/`-V` as the first argument
 * become commands so the caller can handle them without special cases.
 */
export function parseCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv.map((value) => String(value)) : [];
  const first = args[0] ?? '';

  if (first === '--help' || first === '-h') {
    return { command: 'help', ...parseFlags(args.slice(1)) };
  }
  if (first === '--version' || first === '-V') {
    return { command: 'version', ...parseFlags(args.slice(1)) };
  }
  if (first.startsWith('--')) {
    return { command: '', ...parseFlags(args) };
  }
  return { command: first, ...parseFlags(args.slice(1)) };
}

const GEMINI_ACTIONS = new Set(['auth', 'models', 'ask', 'code']);
const GEMINI_MODEL_CHOICES = ['auto', 'flash', 'hydrogen', 'neon', 'carbon'];

export const GEMINI_AUTH_HINT =
  'Run `node src/cli.mjs gemini auth`, sign in to Google in the opened Chrome window, then retry. The CLI never reads or exports cookies.';

/** Split `gemini <action> [prompt...]` positional arguments. */
export function parseGeminiInvocation(positional = []) {
  const items = Array.isArray(positional) ? positional.map((value) => String(value)) : [];
  const action = (items[0] ?? '').trim().toLowerCase();
  if (!action) {
    throw new UsageError(
      'gemini action is required: auth, models, ask, code',
      'Example: `node src/cli.mjs gemini models --json` or `node src/cli.mjs gemini ask "..."`.'
    );
  }
  if (!GEMINI_ACTIONS.has(action)) {
    throw new UsageError(
      `Unknown gemini action: ${action}`,
      'Use one of: auth, models, ask, code. Run `node src/cli.mjs --help` for usage.'
    );
  }
  return { action, prompt: items.slice(1).join(' ').trim() };
}

/** Validate a CLI model value (alias/label/model name) before opening Chrome. */
export function resolveGeminiModel(value, fallback = 'auto') {
  const requested = value == null || String(value).trim() === '' ? fallback : String(value);
  const key = normalizeModel(requested);
  if (!key) {
    throw new GeminiModelUnavailableError(
      `Unknown Gemini model "${requested}". Available: ${GEMINI_MODEL_CHOICES.join(', ')}.`,
      { requested, available: GEMINI_MODEL_CHOICES }
    );
  }
  return key;
}

const NORMAL_CHAT_MODELS = Object.freeze(['auto', 'hydrogen', 'neon']);
const GLIC_CHAT_MESSAGE =
  'Glic mode is diagnostic only for models/reasoning; the Glic chat channel is unavailable in the dedicated profile. Run without --glic.';
const REASONING_CHAT_MESSAGE =
  "Reasoning level is a Glic side-panel feature; the dedicated 9555 profile's Glic host is unavailable. Normal chat supports models Auto/Hydrogen/Neon only.";

/** Normal Gemini web chat supports Auto/Hydrogen/Neon; Glic menu rows are diagnostic. */
export function resolveNormalChatModel(value, fallback = 'auto') {
  const key = resolveGeminiModel(value, fallback);
  if (!NORMAL_CHAT_MODELS.includes(key)) {
    throw new GeminiModelUnavailableError(
      `Model "${key}" is not available in normal Gemini chat. Normal chat supports models Auto/Hydrogen/Neon only.`,
      { requested: key, available: [...NORMAL_CHAT_MODELS] }
    );
  }
  return key;
}

/** Reject Glic/reasoning diagnostics for chat before any browser/session exists. */
function assertChatFlags(flags = {}) {
  if (flags.glic) {
    throw new UsageError(
      GLIC_CHAT_MESSAGE,
      'Run `node src/cli.mjs gemini models --glic --json` for the diagnostic menu.'
    );
  }
  if (flags.reasoning || flags.reasoningLevel !== undefined) {
    throw new UsageError(
      REASONING_CHAT_MESSAGE,
      'Run without --reasoning/--reasoning-level. Use `node src/cli.mjs gemini models` to inspect available chat models.'
    );
  }
}

function wantsJson(argv) {
  for (const token of argv) {
    if (token === '--') return false;
    if (token === '--json') return true;
  }
  return false;
}

function cookieFileFor(flags) {
  return flags.cookies ? path.resolve(flags.cookies) : DEFAULT_COOKIE_FILE;
}

function loadCookies(flags) {
  const file = cookieFileFor(flags);
  if (!fs.existsSync(file)) {
    throw new UsageError(
      `Cookie file not found: ${file}`,
      'Run `node src/cli.mjs auth` once (a visible Chrome window opens), then retry. `node src/cli.mjs doctor` shows cookie status without contacting Google.'
    );
  }

  let jar;
  try {
    jar = CookieJar.fromFile(file);
  } catch (error) {
    throw new UsageError(
      `Cookie file is unreadable: ${file} (${error.message})`,
      'Delete the file and re-run `node src/cli.mjs auth` to recreate it.'
    );
  }

  if (jar.size === 0) {
    throw new UsageError(
      `Cookie file has no cookies: ${file}`,
      'Run `node src/cli.mjs auth` to save fresh Google cookies.'
    );
  }

  return { jar, file };
}

function googleHints(error) {
  const stage = error.details?.stage;
  const hints = [];
  if (stage === 'bot-check') {
    hints.push(CHAT_AUTH_HINT);
    hints.push('Stateful chat stops on a bot check; do not add CAPTCHA evasion or account rotation.');
  } else if (stage === 'page') {
    hints.push(
      'The session looks stale or challenged: re-run `node src/cli.mjs auth`, resolve any consent/CAPTCHA in the visible Chrome window, then retry.'
    );
    hints.push('If AI Mode tokens are still missing, stop: this project does not add CAPTCHA evasion or account rotation.');
  } else if (stage === 'folwr' || stage === 'folif' || stage === 'parse') {
    hints.push('Usually transient: retry once; if it repeats, refresh cookies with `node src/cli.mjs auth`.');
  } else {
    hints.push('Re-run `node src/cli.mjs auth` to refresh cookies/consent.');
  }
  if (Array.isArray(error.details?.cookieNames) && error.details.cookieNames.length) {
    hints.push(`Cookie names in use: ${error.details.cookieNames.join(', ')} (values are never printed).`);
  }
  hints.push('Run `node src/cli.mjs doctor` to check cookies and Chrome locally without contacting Google.');
  return hints;
}

function browserHints(error) {
  if (error.code === 'bot-page' || error.code === 'consent-required') {
    return ['Resolve the page in the visible browser, or refresh cookies with `node src/cli.mjs auth`.'];
  }
  return ['Run `node src/cli.mjs doctor` to check Chrome and cookies locally.'];
}

function geminiHints(error) {
  if (error instanceof GeminiLoginRequiredError) return [GEMINI_AUTH_HINT];
  if (error instanceof GeminiGlicUnavailableError) {
    return [
      'Glic chat is diagnostic only. Use `node src/cli.mjs gemini models --glic --json` to inspect models/reasoning, and normal `gemini ask`/`gemini code` without --glic for chat.'
    ];
  }
  if (error instanceof GeminiModelUnavailableError) {
    return [
      'Normal chat supports Auto/Hydrogen/Neon only. Run `node src/cli.mjs gemini models --json` for usable models, or `gemini models --glic --json` for diagnostics.'
    ];
  }
  if (error instanceof GeminiReasoningUnavailableError) {
    return [
      "Reasoning levels are a Glic side-panel feature; the dedicated 9555 profile's Glic host is unavailable. Run normal chat without --reasoning/--reasoning-level (models Auto/Hydrogen/Neon only)."
    ];
  }
  if (error instanceof GeminiDomError && error.code === 'consent-required') {
    return ['Accept the Google consent/cookie screen once in the dedicated Gemini Chrome window, then retry.'];
  }
  if (error instanceof GeminiTimeoutError) {
    return ['Increase --timeout (milliseconds) or retry; Gemini may still be streaming.'];
  }
  if (error instanceof GeminiError) {
    return [
      'Check the Gemini window opened by `node src/cli.mjs gemini auth`, then run `node src/cli.mjs gemini models --json`.'
    ];
  }
  return [];
}

function errorHints(error) {
  if (error instanceof GoogleRefusedError) return googleHints(error);
  if (error instanceof BrowserError) return browserHints(error);
  if (error instanceof GeminiError) return geminiHints(error);
  if (error instanceof SessionExpiredError) {
    return ['Start a new conversation with `/new`, or retry; stateful chat reloads the session automatically.'];
  }
  if (error instanceof UsageError && error.hint) return [error.hint];
  return [];
}

const TOKEN_PARAM_NAMES = new Set(['srtst', 'garc', 'mlro', 'mlros', 'ei', 'xsrf', 'async', 'elrc', 'mstk', 'folifXsrf']);

function redactUrl(raw) {
  try {
    const url = new URL(raw);
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (TOKEN_PARAM_NAMES.has(key)) {
        url.searchParams.set(key, '[redacted]');
        changed = true;
      }
    }
    return changed ? url.href : raw;
  } catch {
    return raw;
  }
}

function redactDetails(details) {
  if (!details || typeof details !== 'object') return details;
  const copy = { ...details };
  if (typeof copy.url === 'string') copy.url = redactUrl(copy.url);
  return copy;
}

function detailsFor(error) {
  const details = {};
  if (
    error instanceof GoogleRefusedError ||
    error instanceof BrowserError ||
    error instanceof SessionExpiredError ||
    error instanceof GeminiError
  ) {
    Object.assign(details, redactDetails(error.details ?? {}));
  }
  if (error instanceof BrowserError && error.code) details.code = error.code;
  if (error instanceof GeminiError && error.code) details.code = error.code;
  if (error instanceof UsageError && error.hint) details.hint = error.hint;
  return details;
}

function errorPayload(error) {
  const payload = { ok: false, error: error?.message ?? String(error) };
  const details = detailsFor(error);
  if (Object.keys(details).length) payload.details = details;
  return payload;
}

function printError(error, { json = false, showDetails = true } = {}) {
  const hints = [...new Set(errorHints(error))];

  if (json) {
    process.stdout.write(`${JSON.stringify(errorPayload(error))}\n`);
    for (const hint of hints) process.stderr.write(`Hint: ${hint}\n`);
    return;
  }

  console.error(`ERROR: ${error?.message ?? String(error)}`);
  const rich =
    error instanceof GoogleRefusedError ||
    error instanceof BrowserError ||
    error instanceof SessionExpiredError ||
    error instanceof GeminiError;
  const details = detailsFor(error);
  if (showDetails && rich && Object.keys(details).length) console.error(JSON.stringify(details, null, 2));
  for (const hint of hints) console.error(`Hint: ${hint}`);
}

function flushStdout() {
  return new Promise((resolve) => {
    process.stdout.write('', () => resolve());
  });
}

function chromeCandidates() {
  const list = [];
  if (process.env.CHROME_PATH) list.push(process.env.CHROME_PATH);
  list.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  list.push('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');
  if (process.env.LOCALAPPDATA) {
    list.push(path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  return [...new Set(list)];
}

function inspectChrome() {
  const candidates = chromeCandidates();
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  return { path: found ?? candidates[0], exists: Boolean(found), candidates };
}

function inspectNode() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  return {
    version: process.versions.node,
    required: `>=${NODE_REQUIRED_MAJOR}`,
    ok: Number.isFinite(major) && major >= NODE_REQUIRED_MAJOR
  };
}

function inspectPwsh() {
  try {
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });
    if (result.error) {
      return { ok: false, error: result.error.code === 'ENOENT' ? 'not found on PATH' : result.error.message };
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr ?? '').trim().split(/\r?\n/)[0];
      return { ok: false, error: stderr || `exit code ${result.status}` };
    }
    const version = String(result.stdout ?? '').trim().split(/\r?\n/)[0] || 'unknown';
    return { ok: true, version };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function inspectCookies(file) {
  if (!fs.existsSync(file)) return { file, exists: false, valid: false };

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { file, exists: true, valid: false, error: error.message };
  }

  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.cookies) ? raw.cookies : null;
  if (!list) return { file, exists: true, valid: false, error: 'no cookies array' };

  const now = Date.now();
  const expired = list.filter((cookie) => {
    const expires = Number(cookie?.expires);
    return Number.isFinite(expires) && expires > 0 && expires * 1000 <= now;
  }).length;
  const savedAt = !Array.isArray(raw) && typeof raw.savedAt === 'string' ? raw.savedAt : null;
  const savedMs = savedAt ? Date.parse(savedAt) : NaN;
  const savedAgeDays = Number.isFinite(savedMs)
    ? Math.round(((now - savedMs) / 86400000) * 10) / 10
    : null;

  return {
    file,
    exists: true,
    valid: true,
    count: list.length,
    names: list.map((cookie) => cookie?.name).filter(Boolean),
    savedAt,
    savedAgeDays,
    source: !Array.isArray(raw) && typeof raw.source === 'string' ? raw.source : null,
    expired
  };
}

async function runDoctor(flags) {
  const cookieFile = cookieFileFor(flags);
  const dataDir = path.dirname(cookieFile);
  const node = inspectNode();
  const cookies = inspectCookies(cookieFile);
  const chrome = inspectChrome();
  const pwsh = inspectPwsh();
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  add('node', node.ok ? 'ok' : 'fail', `${node.version} (requires ${node.required})`);

  if (!cookies.exists) {
    add('cookies', 'fail', `not found: ${cookieFile}`);
  } else if (!cookies.valid) {
    add('cookies', 'fail', `invalid: ${cookieFile} (${cookies.error})`);
  } else {
    add('cookies', cookies.count > 0 ? 'ok' : 'fail', `${cookies.count} cookie(s) in ${cookieFile}`);
    if (cookies.savedAt) {
      const tooOld = cookies.savedAgeDays != null && cookies.savedAgeDays > COOKIE_AGE_WARN_DAYS;
      add(
        'cookies age',
        tooOld ? 'warn' : 'ok',
        `${cookies.savedAgeDays ?? '?'} day(s) since ${cookies.savedAt}${tooOld ? '; refresh with `node src/cli.mjs auth`' : ''}`
      );
    } else {
      add('cookies age', 'warn', 'no savedAt in the cookie file; age is unknown');
    }
    add(
      'cookies expiry',
      cookies.expired > 0 ? 'warn' : 'ok',
      cookies.expired > 0 ? `${cookies.expired} expired cookie(s)` : 'no expired cookies'
    );
  }

  add(
    'chrome',
    chrome.exists ? 'ok' : 'warn',
    chrome.exists ? chrome.path : `not found (needed only for auth); tried: ${chrome.candidates.join(' | ')}`
  );
  add(
    'pwsh',
    pwsh.ok ? 'ok' : 'warn',
    pwsh.ok
      ? `${pwsh.version} (PowerShell 7, used by the shell tool)`
      : `not available on PATH (${pwsh.error}); the shell tool needs PowerShell 7. Install: winget install --id Microsoft.PowerShell -e`
  );
  add('data dir', fs.existsSync(dataDir) ? 'ok' : 'warn', dataDir);

  let live = null;
  if (flags.live) {
    if (!cookies.valid || cookies.count === 0) {
      add('live', 'fail', 'skipped: no usable cookies');
    } else {
      try {
        const { jar } = loadCookies(flags);
        const started = Date.now();
        const result = await ask(DOCTOR_LIVE_PROMPT, {
          cookies: jar,
          lang: flags.lang || 'ru',
          timeoutMs: flags.timeout
        });
        const elapsedMs = Number.isFinite(result.elapsedMs) ? result.elapsedMs : Date.now() - started;
        live = { ok: true, elapsedMs, answerPreview: result.answer.slice(0, 120) };
        add('live', 'ok', `${elapsedMs} ms`);
      } catch (error) {
        live = {
          ok: false,
          error: error.message,
          stage: error.details?.stage ?? null
        };
        add('live', 'fail', error.message);
        if (!flags.json) printError(error);
      }
    }
  }

  const failed = checks.filter((check) => check.status === 'fail').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  const report = {
    ok: failed === 0,
    cookieFile,
    node,
    cookies,
    chrome: { path: chrome.path, exists: chrome.exists, candidates: chrome.candidates },
    pwsh,
    checks,
    summary: { failed, warned },
    ...(flags.live ? { live } : {})
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      flags.live
        ? 'doctor: local checks + one live ask (--live)'
        : 'doctor: local checks only (Google is contacted only with --live)'
    );
    for (const check of checks) console.log(`[${check.status}] ${check.name}: ${check.detail}`);
    if (cookies.valid && cookies.names?.length) console.log(`cookie names: ${cookies.names.join(', ')}`);
    console.log(`Result: ${report.ok ? 'OK' : 'FAIL'} (${failed} fail, ${warned} warn)`);
    if (!report.ok) console.log('Next: run `node src/cli.mjs auth`, then `node src/cli.mjs doctor` again.');
  }

  if (!report.ok) process.exitCode = 1;
  return report;
}

function geminiPort(flags) {
  return flags.port ?? DEFAULT_GEMINI_PORT;
}

function geminiWarnings(warnings, warn = (line) => console.error(line)) {
  for (const warning of warnings ?? []) warn(`[warn] ${warning}`);
}

function assertGeminiUsable(session) {
  if (session.status === 'login-required') {
    throw new GeminiLoginRequiredError(
      'Gemini requires a signed-in Google account. Sign in once in the dedicated Chrome window opened by `node src/cli.mjs gemini auth`, then retry. The CLI never reads or exports cookies.',
      { stage: 'login', url: session.url }
    );
  }
  if (session.status === 'consent-required') {
    throw new GeminiDomError(
      'consent-required',
      'Google shows a consent/cookie screen. Accept it once in the dedicated Gemini Chrome window, then retry.',
      { stage: 'consent', url: session.url }
    );
  }
}

function formatModelsTable(models) {
  if (!Array.isArray(models) || models.length === 0) return 'No model rows returned by the Gemini picker.';
  const header = { enabled: 'Enabled', checked: 'Checked', label: 'Label', model: 'Model', description: 'Description' };
  const rows = models.map((model) => ({
    enabled: model.enabled ? 'yes' : 'no',
    checked: model.checked ? 'yes' : 'no',
    label: String(model.label ?? ''),
    model: String(model.model ?? ''),
    description: String(model.description ?? '')
  }));
  const widths = {};
  for (const key of Object.keys(header)) {
    widths[key] = Math.max(header[key].length, ...rows.map((row) => row[key].length));
  }
  const format = (row) =>
    [
      row.enabled.padEnd(widths.enabled),
      row.checked.padEnd(widths.checked),
      row.label.padEnd(widths.label),
      row.model.padEnd(widths.model),
      row.description.padEnd(widths.description)
    ].join('  ');
  const separator = Object.keys(header)
    .map((key) => '-'.repeat(widths[key]))
    .join('  ');
  return [format(header), separator, ...rows.map(format)].join('\n');
}

function formatReasoning(reasoning) {
  if (!reasoning?.present) return 'Reasoning levels: not present in this profile.';
  if (Array.isArray(reasoning.options) && reasoning.options.length) {
    const lines = reasoning.options.map((option) => {
      const marks = [option.checked ? 'selected' : null, option.enabled === false ? 'locked' : null]
        .filter(Boolean)
        .join(', ');
      const name =
        option.label && String(option.label).toLowerCase() !== option.level
          ? `${option.level} (${option.label})`
          : option.level;
      return `  ${name}${marks ? ` [${marks}]` : ''}${option.description ? ` — ${option.description}` : ''}`;
    });
    return [`Reasoning levels (${reasoning.level ?? 'none'} selected):`, ...lines].join('\n');
  }
  return `Reasoning: ${reasoning.enabled ? 'on' : 'off'}${reasoning.disabled ? ' (disabled)' : ''}`;
}

function geminiAskPayload(result, status) {
  const payload = {
    ok: true,
    action: 'ask',
    status,
    answer: result.answer,
    model: result.model,
    modelLabel: result.modelLabel,
    reasoning: Boolean(result.reasoning),
    reasoningLevel: result.reasoningLevel ?? null,
    url: result.url,
    elapsedMs: result.elapsedMs,
    via: result.via
  };
  if (Array.isArray(result.warnings) && result.warnings.length) payload.warnings = result.warnings;
  if (result.attachments) payload.attachments = result.attachments;
  return payload;
}

export async function runGeminiAuth(flags, deps = {}) {
  if (flags.glic) {
    throw new UsageError(
      '--glic is only supported by `gemini models`.',
      'Run `node src/cli.mjs gemini models --glic --json` for the diagnostic menu.'
    );
  }
  const open = deps.openGemini ?? openGemini;
  const log = deps.log ?? ((text) => console.log(text));
  const warn = deps.warn ?? ((text) => console.error(text));
  const session = await open({
    port: geminiPort(flags),
    keepOpen: true,
    headless: false,
    glic: false
  });

  try {
    const payload = {
      ok: true,
      action: 'auth',
      url: session.url,
      status: session.status,
      warnings: session.warnings
    };

    if (flags.json) {
      log(JSON.stringify(payload, null, 2));
    } else {
      log(`Gemini window: ${session.url}`);
      log(`Status: ${session.status}`);
      geminiWarnings(session.warnings, warn);
      if (session.status === 'login-required') {
        log('Sign in to Google in the opened Chrome window. The CLI does not read or export cookies.');
      } else if (session.status === 'consent-required') {
        log('Accept the Google consent/cookie screen in the opened Chrome window, then retry.');
      } else {
        log('The Gemini window is ready. Sign-in is optional unless you need the Glic diagnostic menu.');
      }
      log('The window stays open. Run `node src/cli.mjs gemini models --json` when done.');
    }
    return payload;
  } finally {
    // keepOpen leaves the browser/tab alive; close only detaches CDP and releases the handle.
    await session.close();
  }
}

export async function runGeminiModels(flags, deps = {}) {
  const open = deps.openGemini ?? openGemini;
  const listMenu = deps.listGeminiMenu ?? listGeminiMenu;
  const log = deps.log ?? ((text) => console.log(text));
  const warn = deps.warn ?? ((text) => console.error(text));
  const glic = Boolean(flags.glic);
  const session = await open({ port: geminiPort(flags), keepOpen: false, headless: false, glic });
  try {
    assertGeminiUsable(session);
    const menu = await listMenu({ cdp: session.cdp, glic });
    const models = Array.isArray(menu?.models) ? menu.models : [];
    const reasoning = menu?.reasoning ?? { present: false, level: null, options: [], kind: null };

    if (flags.json) {
      log(
        JSON.stringify(
          {
            ok: true,
            action: 'models',
            glic,
            status: session.status,
            url: session.url,
            warnings: session.warnings,
            models,
            reasoning
          },
          null,
          2
        )
      );
    } else {
      geminiWarnings(session.warnings, warn);
      log(`Gemini models (${glic ? 'Glic diagnostic' : 'normal chat'}, ${session.status}):`);
      log(formatModelsTable(models));
      log(formatReasoning(reasoning));
    }
    return { models, reasoning, glic };
  } finally {
    await session.close();
  }
}

export async function runGeminiAsk(flags, prompt, deps = {}) {
  assertChatFlags(flags);
  if (!prompt) {
    throw new UsageError('Prompt is empty. Usage: gagent gemini ask "..."', 'Pass the question after the ask action.');
  }
  const model = resolveNormalChatModel(flags.model, 'auto');
  const open = deps.openGemini ?? openGemini;
  const ask = deps.askGemini ?? askGemini;
  const log = deps.log ?? ((text) => console.log(text));
  const warn = deps.warn ?? ((text) => console.error(text));
  const session = await open({ port: geminiPort(flags), keepOpen: false, headless: false, glic: false });
  try {
    assertGeminiUsable(session);
    const result = await ask(prompt, {
      cdp: session.cdp,
      model,
      glic: false,
      timeoutMs: flags.timeout ?? 120000
    });
    if (flags.json) {
      log(JSON.stringify(geminiAskPayload(result, session.status), null, 2));
    } else {
      geminiWarnings(session.warnings, warn);
      geminiWarnings(result.warnings, warn);
      log(result.answer);
    }
    return result;
  } finally {
    await session.close();
  }
}

export async function runGeminiCode(flags, task, deps = {}) {
  assertChatFlags(flags);
  if (!task) {
    throw new UsageError('Task is empty. Usage: gagent gemini code "..."', 'Pass the task after the code action.');
  }
  const model = resolveNormalChatModel(flags.model, 'neon');
  const open = deps.openGemini ?? openGemini;
  const ask = deps.askGemini ?? askGemini;
  const agent = deps.runAgent ?? runAgent;
  const log = deps.log ?? ((text) => console.log(text));
  const warn = deps.warn ?? ((text) => console.error(text));
  const session = await open({ port: geminiPort(flags), keepOpen: false, headless: false, glic: false });
  try {
    assertGeminiUsable(session);
    if (!flags.yes) {
      warn('Note: shell/write_file are disabled without --yes. Read-only tools still work.');
    }
    const result = await agent(task, {
      askFn: (prompt) =>
        ask(prompt, {
          cdp: session.cdp,
          model,
          glic: false,
          timeoutMs: flags.timeout ?? 120000
        }),
      yes: Boolean(flags.yes),
      maxSteps: flags.maxSteps ?? DEFAULT_MAX_STEPS,
      onStep: (step) => {
        if (!flags.json) {
          warn(`[${step.step}] ${step.tool} ${JSON.stringify(step.args)}`);
          warn(`    -> ${JSON.stringify(step.result).slice(0, 600)}`);
        }
      }
    });
    if (flags.json) {
      log(JSON.stringify({ ok: !result.failed, action: 'code', model, ...result }, null, 2));
    } else {
      log(result.final);
    }
    if (result.failed) process.exitCode = 1;
    return result;
  } finally {
    await session.close();
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { command, flags, positional } = parseCliArgs(argv);

  if (command === 'version' || flags.version) {
    console.log(VERSION);
    return;
  }

  if (!command || command === 'help' || flags.help) {
    console.log(usage());
    return;
  }

  if (command === 'auth') {
    const result = await auth({
      waitMs: flags.wait ?? 8000,
      headless: Boolean(flags.headless),
      keepOpen: Boolean(flags.keepOpen)
    });
    if (flags.json) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    else {
      console.log(`Saved ${result.count} Google cookies to ${result.cookieFile}`);
      console.log(`Cookie names: ${result.names.join(', ')}`);
      if (result.chromePath) console.log(`Chrome: ${result.chromePath}`);
      for (const warning of result.warnings ?? []) console.warn(`WARNING: ${warning}`);
      console.log(result.reused ? 'Reused existing debug browser.' : 'Closed the auth browser.');
    }
    if (result.keptOpen) {
      await flushStdout();
      process.exit(0);
    }
    return;
  }

  if (command === 'ask') {
    const prompt = positional.join(' ').trim();
    if (!prompt) {
      throw new UsageError('Prompt is empty. Usage: gagent ask "..."', 'Pass the question as the first positional argument.');
    }
    if (flags.browser) {
      const result = await askBrowser(prompt, {
        port: flags.port ?? 9444,
        headless: Boolean(flags.headless),
        keepOpen: Boolean(flags.keepOpen),
        timeoutMs: flags.timeout ?? 60000
      });
      if (flags.json) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
      else console.log(result.answer);
      return;
    }
    const { jar, file } = loadCookies(flags);
    const result = await ask(prompt, { cookies: jar, lang: flags.lang || 'ru', timeoutMs: flags.timeout });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, answer: result.answer, elapsedMs: result.elapsedMs, cookieFile: file }, null, 2));
    } else {
      console.log(result.answer);
    }
    return;
  }

  if (command === 'chat') {
    const { jar } = loadCookies(flags);
    const lang = flags.lang || 'ru';
    const timeoutMs = flags.timeout;
    const result = await runChat({
      askFn: (prompt) => ask(prompt, { cookies: jar, lang, timeoutMs }),
      openSession: (message) => openSession(message, { cookies: jar, lang, timeoutMs }),
      followUp: (session, message) => followUp(session, message, { timeoutMs }),
      isSessionExpired: (error) => error instanceof SessionExpiredError,
      json: Boolean(flags.json),
      onError: (error) => printError(error, { json: false, showDetails: false })
    });
    if (result.stopped) process.exitCode = 1;
    if (flags.json && !result.exitEmitted) {
      console.log(
        JSON.stringify({
          ok: !result.stopped,
          command: 'exit',
          mode: result.mode,
          turns: result.turns,
          ...(result.stopped ? { stopped: result.stopped } : {})
        })
      );
    }
    return;
  }

  if (command === 'agent') {
    const task = positional.join(' ').trim();
    if (!task) {
      throw new UsageError('Task is empty. Usage: gagent agent "..."', 'Pass the task as the first positional argument.');
    }
    const { jar, file } = loadCookies(flags);
    if (!flags.yes) {
      console.error('Note: shell/write_file are disabled without --yes. Read-only tools still work.');
    }
    const result = await runAgent(task, {
      askFn: (prompt) => ask(prompt, { cookies: jar, lang: flags.lang || 'ru', timeoutMs: flags.timeout }),
      yes: Boolean(flags.yes),
      maxSteps: flags.maxSteps ?? DEFAULT_MAX_STEPS,
      onStep: (step) => {
        if (!flags.json) {
          console.error(`[${step.step}] ${step.tool} ${JSON.stringify(step.args)}`);
          console.error(`    -> ${JSON.stringify(step.result).slice(0, 600)}`);
        }
      }
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: !result.failed, ...result, cookieFile: file }, null, 2));
    } else {
      console.log(result.final);
    }
    if (result.failed) process.exitCode = 1;
    return;
  }

  if (command === 'gemini') {
    const { action, prompt } = parseGeminiInvocation(positional);
    if (action === 'auth') {
      await runGeminiAuth(flags);
      return;
    }
    if (action === 'models') {
      await runGeminiModels(flags);
      return;
    }
    if (action === 'ask') {
      await runGeminiAsk(flags, prompt);
      return;
    }
    await runGeminiCode(flags, prompt);
    return;
  }

  if (command === 'doctor') {
    await runDoctor(flags);
    return;
  }

  throw new UsageError(`Unknown command: ${command}`, 'Run `node src/cli.mjs --help` for usage.');
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((error) => {
    printError(error, { json: wantsJson(process.argv.slice(2)) });
    process.exitCode = 1;
  });
}
