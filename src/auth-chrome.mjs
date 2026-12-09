import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CdpClient, createTarget, waitForHttp } from './cdp.mjs';

const PORT = 9333;
const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DATA_DIR = path.resolve('.gagent');
const PROFILE_DIR = path.join(DATA_DIR, 'chrome-profile');
const COOKIE_FILE = path.join(DATA_DIR, 'cookies.json');
const AI_MODE_URL = 'https://www.google.com/search?q=&udm=50&hl=ru';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chromePath() {
  const candidate = process.env.CHROME_PATH || DEFAULT_CHROME;
  if (!fs.existsSync(candidate)) {
    throw new Error(`Chrome not found at ${candidate}. Set CHROME_PATH.`);
  }
  return candidate;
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

export async function auth({ waitMs = 8000, headless = false, keepOpen = false } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let child = null;
  let reused = false;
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
    await waitForHttp(`http://127.0.0.1:${PORT}/json/version`, 20000);
  }

  let target;
  try {
    target = await createTarget(PORT, AI_MODE_URL);
  } catch (error) {
    throw new Error(`Could not open AI Mode tab: ${error.message}`);
  }

  await delay(waitMs);

  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.call('Network.enable');
  const { cookies } = await cdp.call('Network.getAllCookies');
  cdp.close();

  const googleCookies = cookies.filter((cookie) => cookie.domain.endsWith('google.com'));
  if (!googleCookies.length) {
    throw new Error('Google cookies were not found; the page may not have loaded.');
  }

  fs.writeFileSync(
    COOKIE_FILE,
    JSON.stringify(
      {
        savedAt: new Date().toISOString(),
        source: 'auth-chrome',
        cookies: googleCookies
      },
      null,
      2
    ),
    'utf8'
  );

  const result = {
    cookieFile: COOKIE_FILE,
    count: googleCookies.length,
    names: googleCookies.map((cookie) => cookie.name),
    reused,
    keptOpen: keepOpen
  };

  if (!keepOpen) {
    await closeBrowser();
    if (child) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  } else if (child) {
    // Leave Chrome running, but do not keep the Node process alive.
    child.unref();
  }

  return result;
}

export { COOKIE_FILE, DATA_DIR, PROFILE_DIR };
