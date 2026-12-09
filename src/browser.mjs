/**
 * Browser-CDP fallback for Google AI Mode.
 *
 * This module is deliberately separate from the HTTP flow in `google.mjs`:
 * `ask` stays browserless, `askBrowser` drives a real Chrome tab over CDP when
 * the HTTP flow is blocked or the UI is needed (consent/CAPTCHA recovery,
 * future vision/upload features). It must not leak into the default path.
 *
 * Feasibility note (2026-12-10): a fresh `--headless=new` profile was
 * bot-blocked by Google's "unusual traffic" page, while a visible window
 * worked. `headless` therefore defaults to false. This module never solves or
 * bypasses a CAPTCHA: it stops and reports the bot page instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CdpClient, createTarget, waitForHttp } from './cdp.mjs';
import { parseAnswer } from './html.mjs';
import { redactUrl } from './http.mjs';

const GOOGLE_SEARCH = 'https://www.google.com/search';
const DEFAULT_PORT = 9444;
const DEFAULT_PROFILE_DIR = '.gagent/browser-profile';
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_WINDOW_SIZE = '1280,960';
const POLL_INTERVAL_MS = 500;
const REUSE_TIMEOUT_MS = 1200;
const STARTUP_TIMEOUT_MS = 20000;
const CONNECT_TIMEOUT_MS = 5000;
const EVALUATE_TIMEOUT_MS = 8000;
const CLOSE_TIMEOUT_MS = 5000;

/** The status line Google renders when an AI Mode answer is complete. */
export const READY_TEXT = 'Ответ от режима ИИ готов';

/**
 * How long the aimfl text must stay unchanged before it is accepted as a
 * complete answer without an explicit completion marker.
 *
 * Live smoke (2026-12-10): the first chunk ("Фотосинтез — это") stayed
 * unchanged for more than 1.5 s while the rest of the answer was generated, so
 * a short quiet window returns truncated text. The completion marker is the
 * primary signal; this fallback is intentionally long and only matters when
 * Google does not expose the marker (other locale/layout).
 */
export const STABLE_TEXT_MS = 15000;

const READY_MARKERS = [
  'ответ от режима ии готов',
  'the ai mode response is ready',
  'ai mode response is ready',
  'response from ai mode is ready'
];

const BOT_TEXT_MARKERS = [
  'our systems have detected unusual traffic',
  'unusual traffic from your computer network',
  'наши системы обнаружили необычный трафик',
  'необычный трафик из вашей сети'
];

const CONSENT_TEXT_MARKERS = ['before you continue', 'прежде чем перейти'];

const DEFAULT_CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class BrowserError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
    // The page title can echo the user's prompt; never keep it in details.
    this.details = { ...details };
    delete this.details.title;
  }
}

/**
 * Build the direct AI Mode URL used by the browser tab.
 * Percent-encoded like the HTTP flow, so `q` is safe for any prompt.
 */
export function buildAiModeUrl(prompt, { hl = 'ru' } = {}) {
  const text = String(prompt ?? '');
  if (!text.trim()) throw new Error('Prompt is empty');
  return `${GOOGLE_SEARCH}?q=${encodeURIComponent(text)}&udm=50&hl=${encodeURIComponent(hl)}`;
}

/**
 * Pure readiness predicate for a page snapshot.
 *
 * An answer needs aimfl text plus either the page's completion marker or a
 * stable text: unchanged for at least STABLE_TEXT_MS. The stability fallback
 * exists because Google may not expose the marker to every locale/layout.
 */
export function isAnswerReady({
  aimflText = '',
  bodyHasReadyMarker = false,
  stableMs = 0
} = {}) {
  if (!String(aimflText).trim()) return false;
  if (bodyHasReadyMarker === true) return true;
  return Number(stableMs) >= STABLE_TEXT_MS;
}

/** Pure detector for Google's bot-check page and its text markers. */
export function isBotPage({ url = '', title = '', bodyHasBotText = false } = {}) {
  if (bodyHasBotText === true) return true;
  const text = `${url} ${title}`.toLowerCase();
  if (text.includes('/sorry')) return true;
  return BOT_TEXT_MARKERS.some((marker) => text.includes(marker));
}

/** Pure detector for a pending Google consent screen. */
export function isConsentPage({ url = '', title = '' } = {}) {
  const text = `${url} ${title}`.toLowerCase();
  if (text.includes('consent.google.com')) return true;
  return CONSENT_TEXT_MARKERS.some((marker) => text.includes(marker));
}

/**
 * Pure answer extraction.
 * The full page parser is authoritative: it handles the `aimc` container with
 * the complete answer and the `aimfl` text subtrees. The direct aimfl string
 * from the CDP snapshot is only a fallback for when the parser yields nothing.
 */
export function extractAnswer({ aimflText = '', html = '' } = {}) {
  const source = String(html ?? '');
  if (source.trim()) {
    const parsed = parseAnswer(source).trim();
    if (parsed) return parsed;
  }
  return String(aimflText ?? '').trim();
}

/**
 * Page-side expression that returns a plain snapshot of the AI Mode tab.
 * Kept as a pure string builder so tests can compile it without a browser.
 */
export function pageSnapshotExpression({ includeHtml = false } = {}) {
  const htmlPart = includeHtml
    ? ",\n      html: document.documentElement ? document.documentElement.outerHTML : ''"
    : '';
  return `(() => {
    const readyMarkers = ${JSON.stringify(READY_MARKERS)};
    const botMarkers = ${JSON.stringify(BOT_TEXT_MARKERS)};
    const isTopLevel = (node) => {
      const parent = node.parentElement;
      return !parent || !parent.closest('[data-subtree*="aimfl"]');
    };
    const answers = Array.from(document.querySelectorAll('[data-subtree*="aimfl"]'))
      .filter(isTopLevel)
      .map((node) => (node.innerText || node.textContent || '').trim())
      .filter(Boolean);
    const bodyText = document.body ? document.body.innerText : '';
    const bodyLower = bodyText.toLowerCase().replace(/\\s+/g, ' ');
    return {
      url: location.href,
      title: document.title || '',
      aimflText: answers.join('\\n\\n'),
      bodyHasReadyMarker: readyMarkers.some((marker) => bodyLower.includes(marker)),
      bodyHasBotText: botMarkers.some((marker) => bodyLower.includes(marker))${htmlPart}
    };
  })()`;
}

/**
 * Pure text-stability tracker for the poll loop.
 * Returns the current text, when it was first seen and how long it has been
 * unchanged. Passing the returned state through the next poll keeps the chain
 * explicit and testable without timers.
 */
export function updateTextStability(previous = {}, text = '', now = Date.now()) {
  const current = String(text ?? '').trim();
  if (!current) return { text: null, since: 0, stableMs: 0 };
  if (current !== previous.text) return { text: current, since: now, stableMs: 0 };
  const since = previous.since > 0 ? previous.since : now;
  return { text: current, since, stableMs: Math.max(0, now - since) };
}

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function evaluate(cdp, expression) {
  const response = await cdp.call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: false
  });
  if (response?.exceptionDetails) {
    throw new Error(response.exceptionDetails.text || 'Page evaluation failed');
  }
  return response?.result?.value;
}

function readState(cdp, { includeHtml = false } = {}) {
  return withTimeout(
    evaluate(cdp, pageSnapshotExpression({ includeHtml })),
    EVALUATE_TIMEOUT_MS,
    'Timed out evaluating the page over CDP'
  );
}

function assertPageUsable(state, { headless }) {
  if (!state) return;
  if (isBotPage(state)) {
    throw new BrowserError(
      'bot-page',
      'Google returned its bot-check page (/sorry). This tool never solves CAPTCHAs; open the visible browser, pass the check manually and retry.',
      { url: redactUrl(state.url), headless }
    );
  }
  if (isConsentPage(state)) {
    throw new BrowserError(
      'consent-required',
      'Google shows a consent screen. Accept it once in the visible browser, then retry.',
      { url: redactUrl(state.url) }
    );
  }
}

async function detectEndpoint(endpoint, port) {
  try {
    const version = await waitForHttp(`${endpoint}/json/version`, REUSE_TIMEOUT_MS);
    if (!version?.webSocketDebuggerUrl) {
      throw new BrowserError(
        'cdp-unreachable',
        `Port ${port} is occupied but does not look like a Chrome DevTools endpoint.`,
        { port }
      );
    }
    return version;
  } catch (error) {
    if (error instanceof BrowserError) throw error;
    return null;
  }
}

function resolveChromePath(explicitPath) {
  const candidates = [explicitPath, process.env.CHROME_PATH, ...DEFAULT_CHROME_PATHS].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new BrowserError(
    'chrome-not-found',
    `Chrome not found. Set CHROME_PATH, pass chromePath, or install Chrome in a default location. Tried: ${candidates.join('; ')}`,
    { tried: candidates }
  );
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

async function closeTarget(version, targetId) {
  const cdp = new CdpClient(version.webSocketDebuggerUrl);
  try {
    await withTimeout(cdp.ready(), CONNECT_TIMEOUT_MS, 'CDP connect timed out');
    await withTimeout(
      cdp.call('Target.closeTarget', { targetId }),
      CLOSE_TIMEOUT_MS,
      'Target.closeTarget timed out'
    );
  } catch {
    // Best effort; the parent browser belongs to the caller and stays open.
  } finally {
    cdp.close();
  }
}

/**
 * Ask Google AI Mode through a real Chrome tab over CDP.
 *
 * Reuses a Chrome already listening on `port`; otherwise launches Chrome with a
 * dedicated profile. A visible window is the supported mode because headless
 * Chrome was bot-blocked in the feasibility run. Resolves with the answer text
 * and never attempts to solve a CAPTCHA.
 *
 * @returns {Promise<{answer: string, url: string, elapsedMs: number, browserStarted: boolean, targetId: string|null}>}
 */
export async function askBrowser(prompt, options = {}) {
  const {
    port = DEFAULT_PORT,
    profileDir = DEFAULT_PROFILE_DIR,
    headless = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    keepOpen = false,
    chromePath
  } = options;

  const pageUrl = buildAiModeUrl(prompt);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid CDP port: ${port}`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
  }

  const started = Date.now();
  const endpoint = `http://127.0.0.1:${port}`;
  let child = null;
  let browserStarted = false;
  let version = null;
  let target = null;
  let pageCdp = null;
  let spawnError = null;

  const cleanup = async () => {
    if (pageCdp) {
      pageCdp.close();
      pageCdp = null;
    }
    if (keepOpen) {
      if (child) child.unref();
      return;
    }
    if (browserStarted) {
      await closeSpawnedBrowser(version, child);
      return;
    }
    if (target?.id && version?.webSocketDebuggerUrl) {
      await closeTarget(version, target.id);
    }
  };

  try {
    version = await detectEndpoint(endpoint, port);

    if (!version) {
      const executable = resolveChromePath(chromePath);
      const resolvedProfile = path.resolve(profileDir);
      fs.mkdirSync(resolvedProfile, { recursive: true });
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${resolvedProfile}`,
        '--no-first-run',
        '--no-default-browser-check',
        `--window-size=${DEFAULT_WINDOW_SIZE}`,
        'about:blank'
      ];
      if (headless) args.unshift('--headless=new');
      child = spawn(executable, args, { stdio: 'ignore', detached: keepOpen });
      browserStarted = true;
      child.once('error', (error) => {
        spawnError = error;
      });
      try {
        version = await waitForHttp(`${endpoint}/json/version`, STARTUP_TIMEOUT_MS);
      } catch {
        throw new BrowserError(
          'cdp-unreachable',
          `Chrome did not expose CDP on port ${port}. The port may be busy, the profile may be locked by another Chrome, or the launch failed.`,
          { port, profileDir: resolvedProfile, spawnError: spawnError?.message ?? null }
        );
      }
      if (!version?.webSocketDebuggerUrl) {
        throw new BrowserError(
          'cdp-unreachable',
          `Chrome on port ${port} did not return a DevTools WebSocket URL.`,
          { port }
        );
      }
    }

    try {
      target = await createTarget(port, pageUrl);
    } catch (error) {
      throw new BrowserError('cdp-unreachable', `Could not open a Chrome tab over CDP: ${error.message}`, {
        port
      });
    }
    if (!target?.webSocketDebuggerUrl) {
      throw new BrowserError(
        'cdp-unreachable',
        'The new Chrome tab did not return a DevTools WebSocket URL.',
        { port }
      );
    }

    try {
      pageCdp = new CdpClient(target.webSocketDebuggerUrl);
      await withTimeout(pageCdp.ready(), CONNECT_TIMEOUT_MS, 'Timed out connecting to the new tab');
      await withTimeout(
        pageCdp.call('Runtime.enable'),
        EVALUATE_TIMEOUT_MS,
        'Runtime.enable timed out'
      );
    } catch (error) {
      throw new BrowserError('cdp-unreachable', `Could not attach to the new Chrome tab: ${error.message}`, {
        port
      });
    }

    const deadline = started + timeoutMs;
    let state = null;
    let lastError = null;
    let ready = false;
    let stability = { text: null, since: 0, stableMs: 0 };
    let markerCandidate = null;

    while (Date.now() < deadline) {
      try {
        state = await readState(pageCdp);
        lastError = null;
        assertPageUsable(state, { headless });

        stability = updateTextStability(stability, state.aimflText);
        const text = stability.text ?? '';
        const stableMs = stability.stableMs;

        // A completion marker alone is not enough: it can appear while the
        // answer text is still being written, so the same text must survive
        // one extra poll. Stable text is accepted once it has not changed for
        // STABLE_TEXT_MS, which already spans several polls.
        const readyByMarker = isAnswerReady({
          aimflText: text,
          bodyHasReadyMarker: state.bodyHasReadyMarker
        });
        const readyByStability = isAnswerReady({ aimflText: text, stableMs });

        if (readyByStability || (readyByMarker && text === markerCandidate)) {
          ready = true;
          break;
        }
        markerCandidate = readyByMarker ? text : null;
      } catch (error) {
        if (error instanceof BrowserError) throw error;
        lastError = error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(POLL_INTERVAL_MS, remaining));
    }

    if (!ready) {
      const headlessHint = headless
        ? ' Headless Chrome was bot-blocked in the feasibility run; use headless: false.'
        : '';
      throw new BrowserError(
        'timeout',
        `AI Mode did not produce an answer within ${timeoutMs} ms.${headlessHint}`,
        {
          url: redactUrl(state?.url ?? pageUrl),
          port,
          headless,
          lastError: lastError?.message ?? null
        }
      );
    }

    let snapshot;
    try {
      snapshot = await readState(pageCdp, { includeHtml: true });
    } catch (error) {
      throw new BrowserError(
        'read-failed',
        `The page reported an answer but could not be read: ${error.message}`,
        { url: redactUrl(state?.url ?? pageUrl) }
      );
    }

    assertPageUsable(snapshot, { headless });
    const answerText = extractAnswer(snapshot);
    if (!answerText) {
      throw new BrowserError(
        'empty-answer',
        'Google AI Mode returned an empty answer; the markup may have changed or the query was refused.',
        { url: redactUrl(snapshot.url) }
      );
    }

    return {
      answer: answerText,
      url: redactUrl(snapshot.url),
      elapsedMs: Date.now() - started,
      browserStarted,
      targetId: target.id ?? null
    };
  } finally {
    try {
      await cleanup();
    } catch {
      // Cleanup is best effort; never mask the original result or error.
    }
  }
}
