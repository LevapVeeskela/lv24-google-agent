import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { CdpClient, createTarget, waitForHttp } from './cdp.mjs';

const PORT = 9333;
const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DATA_DIR = path.resolve('.gagent');
const PROFILE_DIR = path.join(DATA_DIR, 'chrome-profile');
const COOKIE_FILE = path.join(DATA_DIR, 'cookies.json');
const AI_MODE_URL = 'https://www.google.com/search?q=&udm=50&hl=ru';

// Anonymous cookies observed to be sufficient for the browserless AI Mode flow.
// This is a union of the 3-cookie and 6-cookie profiles documented in docs/.
export const AI_MODE_COOKIE_NAMES = Object.freeze([
  'SEARCH_SAMESITE',
  'AEC',
  'SOCS',
  'DV',
  '__Secure-STRP',
  'NID',
  '__Secure-ENID'
]);

const ACCOUNT_COOKIE_NAMES = new Set([
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  'LSID',
  'OSID',
  'ACCOUNT_CHOOSER',
  'SIDCC',
  'SIDTS'
]);

// __Secure-1P/3P account variants and __Secure-*OSID/LSID/APISID variants.
const ACCOUNT_COOKIE_PATTERNS = [
  /^__SECURE-(?:[13]P)?(?:SID|APISID|SAPISID|OSID|LSID)(?:TS|CC)?$/
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function configuredChromePath() {
  return process.env.CHROME_PATH || DEFAULT_CHROME;
}

function chromePath() {
  const candidate = configuredChromePath();
  if (!fs.existsSync(candidate)) {
    throw new Error(`Chrome not found at ${candidate}. Set CHROME_PATH to chrome.exe.`);
  }
  return candidate;
}

export function isGoogleDomain(domain) {
  if (typeof domain !== 'string') return false;
  const normalized = domain.trim().toLowerCase();
  return (
    normalized === 'google.com' ||
    normalized.endsWith('.google.com')
  );
}

/**
 * Domain-only filter. Account-cookie removal is done separately by
 * partitionGoogleCookies so the dropped names can be reported without values.
 */
export function filterGoogleCookies(cookies) {
  if (!Array.isArray(cookies)) return [];
  return cookies.filter((cookie) => cookie && isGoogleDomain(cookie.domain));
}

export function isAccountCookieName(name) {
  if (typeof name !== 'string') return false;
  const normalized = name.trim().toUpperCase();
  if (!normalized) return false;
  return (
    ACCOUNT_COOKIE_NAMES.has(normalized) ||
    ACCOUNT_COOKIE_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

/**
 * Keep only Google-domain cookies and split out account cookies.
 * The returned dropped list contains cookie names only, never values.
 */
export function partitionGoogleCookies(cookies) {
  const googleCookies = filterGoogleCookies(cookies);
  const kept = [];
  const dropped = [];
  for (const cookie of googleCookies) {
    if (isAccountCookieName(cookie.name)) {
      if (!dropped.includes(cookie.name)) dropped.push(cookie.name);
    } else {
      kept.push(cookie);
    }
  }
  return { cookies: kept, accountCookiesDropped: dropped };
}

/**
 * Write JSON through a same-directory temp file + rename, with owner-only
 * permissions where the platform supports them. Windows may ignore the mode.
 */
export function writeCookieFileAtomically(cookieFile, payload) {
  const directory = path.dirname(cookieFile);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tempFile = path.join(
    directory,
    `.${path.basename(cookieFile)}.${process.pid}.${randomUUID()}.tmp`
  );
  try {
    fs.writeFileSync(tempFile, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      mode: 0o600
    });
    try {
      fs.chmodSync(tempFile, 0o600);
    } catch {
      // Windows may not support POSIX modes.
    }
    fs.renameSync(tempFile, cookieFile);
    try {
      fs.chmodSync(cookieFile, 0o600);
    } catch {
      // Windows may not support POSIX modes.
    }
  } catch (error) {
    try {
      fs.rmSync(tempFile, { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}

async function closeBrowser() {
  try {
    const version = await waitForHttp(`http://127.0.0.1:${PORT}/json/version`, 2000);
    const cdp = new CdpClient(version.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.call('Browser.close').catch(() => {});
    cdp.close();
  } catch {
    // browser already gone
  }
}

async function closeTarget(target) {
  if (!target?.id) return;
  try {
    const version = await waitForHttp(`http://127.0.0.1:${PORT}/json/version`, 2000);
    const cdp = new CdpClient(version.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.call('Target.closeTarget', { targetId: target.id }).catch(() => {});
    cdp.close();
  } catch {
    // Target/browser already gone; never close a reused browser.
  }
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    // Kill exactly the spawned child PID; never use a image-name wildcard.
    child.kill();
  } catch {
    // Already exited.
  }
}

async function readPageState(cdp) {
  try {
    const response = await cdp.call('Runtime.evaluate', {
      expression:
        '({ href: location.href, title: document.title, hasTokens: Boolean(document.querySelector("[data-srtst]")) })',
      returnByValue: true
    });
    return response?.result?.value ?? null;
  } catch {
    return null;
  }
}

function buildWarnings({ accountCookiesDropped, exportedCookies, pageState }) {
  const warnings = [];

  if (accountCookiesDropped.length) {
    warnings.push(
      `Dropped account cookies from the export: ${accountCookiesDropped.join(', ')}. ` +
        'AI Mode does not need login cookies; use a dedicated profile and do not sign in.'
    );
  }

  if (
    exportedCookies.length &&
    !exportedCookies.some((cookie) => AI_MODE_COOKIE_NAMES.includes(cookie.name))
  ) {
    warnings.push(
      'None of the known anonymous AI Mode cookies were found ' +
        `(${AI_MODE_COOKIE_NAMES.join(', ')}). If ask fails, re-run auth from a fresh profile.`
    );
  }

  if (!pageState) {
    warnings.push('Could not verify the AI Mode page state via CDP.');
  } else {
    const title = typeof pageState.title === 'string' ? pageState.title : '';
    if (!pageState.hasTokens) {
      warnings.push(
        'AI Mode token markers were not found; cookies were saved anyway. ' +
          'Resolve consent/CAPTCHA in the auth window or re-run auth.'
      );
    }
    if (/(unusual traffic|before you continue|consent|sorry)/i.test(title)) {
      warnings.push(
        `Google may be showing a consent or bot-check page (title: ${title}). ` +
          'Resolve it in the auth window and re-run auth.'
      );
    }
  }

  return warnings;
}

export async function waitForChromeEndpoint(url, timeoutMs = 20000, { getSpawnError, poll } = {}) {
  const check = poll ?? ((targetUrl, remainingMs) => waitForHttp(targetUrl, remainingMs));
  const started = Date.now();
  while (true) {
    const spawnError = getSpawnError?.();
    if (spawnError) throw spawnError;
    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) {
      throw new Error(`Timed out waiting for ${url}`);
    }
    const sliceMs = Math.min(300, timeoutMs - elapsed);
    try {
      return await check(url, sliceMs);
    } catch {
      const afterError = getSpawnError?.();
      if (afterError) throw afterError;
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`Timed out waiting for ${url}`);
      }
      await delay(Math.min(100, Math.max(0, timeoutMs - (Date.now() - started))));
    }
  }
}

export async function auth({ waitMs = 8000, headless = false, keepOpen = false } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(DATA_DIR, 0o700);
  } catch {
    // Windows may not support POSIX modes.
  }

  let child = null;
  let spawnError = null;
  let started = false;
  let reused = false;
  let completed = false;
  let cdp = null;
  let target = null;

  try {
    try {
      await waitForHttp(`http://127.0.0.1:${PORT}/json/version`, 1200);
      reused = true;
    } catch {
      const args = [
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${PROFILE_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,960',
        'about:blank'
      ];
      if (headless) args.unshift('--headless=new');
      child = spawn(chromePath(), args, { stdio: 'ignore', detached: keepOpen });
      child.on('error', (err) => {
        spawnError = err;
      });
      started = true;
      await waitForChromeEndpoint(`http://127.0.0.1:${PORT}/json/version`, 20000, {
        getSpawnError: () => spawnError
      });
    }

    try {
      target = await createTarget(PORT, AI_MODE_URL);
    } catch (error) {
      throw new Error(`Could not open AI Mode tab: ${error.message}`);
    }

    await delay(waitMs);

    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.call('Network.enable');
    const { cookies } = await cdp.call('Network.getAllCookies');
    const pageState = await readPageState(cdp);
    cdp.close();
    cdp = null;

    const googleCookies = filterGoogleCookies(cookies);
    if (!googleCookies.length) {
      throw new Error(
        `Google cookies were not found; the page may not have loaded. ` +
          `Chrome path: ${configuredChromePath()}`
      );
    }

    const { cookies: exportedCookies, accountCookiesDropped } = partitionGoogleCookies(googleCookies);
    if (!exportedCookies.length) {
      throw new Error(
        `Only account cookies were found (${accountCookiesDropped.join(', ')}). ` +
          'Sign out of the auth Chrome profile, or use a fresh profile, then re-run auth.'
      );
    }

    const warnings = buildWarnings({ accountCookiesDropped, exportedCookies, pageState });

    writeCookieFileAtomically(COOKIE_FILE, {
      savedAt: new Date().toISOString(),
      source: 'auth-chrome',
      accountCookiesDropped,
      cookies: exportedCookies
    });

    const result = {
      cookieFile: COOKIE_FILE,
      count: exportedCookies.length,
      names: exportedCookies.map((cookie) => cookie.name),
      reused,
      keptOpen: Boolean(started && keepOpen),
      accountCookiesDropped,
      warnings,
      chromePath: configuredChromePath()
    };

    completed = true;
    return result;
  } finally {
    if (cdp) {
      cdp.close();
      cdp = null;
    }

    if (started) {
      if (keepOpen && completed) {
        child?.unref();
      } else {
        if (child && child.exitCode === null) await closeBrowser();
        killChild(child);
      }
    } else if (target && (!keepOpen || !completed)) {
      // The endpoint was reused: close only the tab this run created, never the browser.
      await closeTarget(target);
    }
  }
}

export { COOKIE_FILE, DATA_DIR, PROFILE_DIR };
