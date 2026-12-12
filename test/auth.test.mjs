import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AI_MODE_COOKIE_NAMES,
  filterGoogleCookies,
  isAccountCookieName,
  isGoogleDomain,
  partitionGoogleCookies,
  waitForChromeEndpoint,
  writeCookieFileAtomically
} from '../src/auth-chrome.mjs';
import { appendBoundedOutput, parseNdjson } from '../scripts/swarm-smoke.mjs';

function makeCookie(name, domain = '.google.com', value = 'fake-value') {
  return {
    name,
    value,
    domain,
    path: '/',
    secure: true,
    httpOnly: true
  };
}

test('isGoogleDomain accepts exact Google domains and subdomains only', () => {
  assert.equal(isGoogleDomain('google.com'), true);
  assert.equal(isGoogleDomain('.google.com'), true);
  assert.equal(isGoogleDomain('www.google.com'), true);
  assert.equal(isGoogleDomain('accounts.google.com'), true);
  assert.equal(isGoogleDomain('foo.bar.google.com'), true);
  assert.equal(isGoogleDomain('WWW.GOOGLE.COM'), true);

  assert.equal(isGoogleDomain('evilgoogle.com'), false);
  assert.equal(isGoogleDomain('notgoogle.com'), false);
  assert.equal(isGoogleDomain('google.com.evil.com'), false);
  assert.equal(isGoogleDomain('www.google.com.evil.com'), false);
  assert.equal(isGoogleDomain('google.co'), false);
  assert.equal(isGoogleDomain(''), false);
  assert.equal(isGoogleDomain(null), false);
  assert.equal(isGoogleDomain(42), false);
});

test('filterGoogleCookies keeps Google cookies and rejects lookalike domains', () => {
  const input = [
    makeCookie('ONLY_GOOGLE', 'google.com'),
    makeCookie('DOT_GOOGLE', '.google.com'),
    makeCookie('WWW_GOOGLE', 'www.google.com'),
    makeCookie('ACCOUNTS_GOOGLE', 'accounts.google.com'),
    makeCookie('DEEP_GOOGLE', 'a.b.google.com'),
    makeCookie('UPPER_GOOGLE', 'WWW.GOOGLE.COM'),
    makeCookie('EVIL_GOOGLE', 'evilgoogle.com'),
    makeCookie('SUFFIX_ATTACK', 'google.com.evil.com'),
    makeCookie('NOT_GOOGLE', 'notgoogle.com'),
    makeCookie('SHORT_GOOGLE', 'google.co'),
    makeCookie('DEEP_EVIL', 'www.google.com.evil.com')
  ];

  const kept = filterGoogleCookies(input);
  assert.deepEqual(
    kept.map((cookie) => cookie.name),
    ['ONLY_GOOGLE', 'DOT_GOOGLE', 'WWW_GOOGLE', 'ACCOUNTS_GOOGLE', 'DEEP_GOOGLE', 'UPPER_GOOGLE']
  );
  assert.equal(input.length, 11, 'filter must not mutate the input array');
});

test('filterGoogleCookies handles empty and malformed input', () => {
  assert.deepEqual(filterGoogleCookies([]), []);
  assert.deepEqual(filterGoogleCookies(null), []);
  assert.deepEqual(filterGoogleCookies(undefined), []);
  assert.deepEqual(filterGoogleCookies('not-an-array'), []);
  assert.deepEqual(filterGoogleCookies([null, {}, { domain: 42 }, { name: 'X' }]), []);
});

test('isAccountCookieName detects account cookies and obvious variants', () => {
  const accountNames = [
    'SID',
    'HSID',
    'SSID',
    'APISID',
    'SAPISID',
    'LSID',
    'OSID',
    'ACCOUNT_CHOOSER',
    'SIDCC',
    'SIDTS',
    '__Secure-1PSID',
    '__Secure-3PSID',
    '__Secure-1PAPISID',
    '__Secure-3PAPISID',
    '__Secure-1PSIDTS',
    '__Secure-3PSIDTS',
    '__Secure-1PSIDCC',
    '__Secure-3PSIDCC',
    '__Secure-OSID',
    '__Secure-LSID',
    '__Secure-APISID'
  ];

  for (const name of accountNames) {
    assert.equal(isAccountCookieName(name), true, `expected ${name} to be an account cookie`);
    assert.equal(
      isAccountCookieName(name.toLowerCase()),
      true,
      `expected lowercase ${name.toLowerCase()} to be an account cookie`
    );
  }

  const anonymousNames = [
    'SEARCH_SAMESITE',
    'AEC',
    'SOCS',
    'DV',
    '__Secure-STRP',
    'NID',
    '__Secure-ENID',
    'CONSENT',
    'PREF',
    'UULE'
  ];
  for (const name of anonymousNames) {
    assert.equal(isAccountCookieName(name), false, `expected ${name} to be kept`);
  }

  assert.equal(isAccountCookieName(null), false);
  assert.equal(isAccountCookieName(''), false);
  assert.equal(isAccountCookieName('   '), false);
});

test('partitionGoogleCookies drops account cookies and returns names only', () => {
  const sidValue = 'FAKE_SID_VALUE_MUST_NOT_ESCAPE';
  const hsidValue = 'FAKE_HSID_VALUE_MUST_NOT_ESCAPE';
  const input = [
    makeCookie('SID', '.google.com', sidValue),
    makeCookie('HSID', 'www.google.com', hsidValue),
    makeCookie('NID', '.google.com', 'anonymous-nid'),
    makeCookie('__Secure-ENID', 'www.google.com', 'anonymous-enid'),
    makeCookie('NID', 'evilgoogle.com', 'lookalike-value'),
    makeCookie('SID', 'notgoogle.com', 'not-google-value')
  ];

  const { cookies, accountCookiesDropped } = partitionGoogleCookies(input);
  assert.deepEqual(accountCookiesDropped, ['SID', 'HSID']);
  assert.deepEqual(cookies.map((cookie) => cookie.name), ['NID', '__Secure-ENID']);

  const namesOnly = JSON.stringify(accountCookiesDropped);
  assert.equal(namesOnly.includes(sidValue), false);
  assert.equal(namesOnly.includes(hsidValue), false);
  assert.equal(JSON.stringify(cookies).includes(sidValue), false);
  assert.equal(JSON.stringify(cookies).includes(hsidValue), false);
  assert.equal(JSON.stringify(cookies).includes('lookalike-value'), false);
});

test('partitionGoogleCookies keeps the known anonymous AI Mode set', () => {
  const input = AI_MODE_COOKIE_NAMES.map((name) => makeCookie(name, '.google.com', 'fake-anon'));
  const { cookies, accountCookiesDropped } = partitionGoogleCookies(input);

  assert.deepEqual(accountCookiesDropped, []);
  assert.deepEqual(cookies.map((cookie) => cookie.name), [...AI_MODE_COOKIE_NAMES]);
});

test('partitionGoogleCookies deduplicates dropped names and handles empty input', () => {
  const duplicates = [
    makeCookie('SID', '.google.com'),
    makeCookie('SID', 'www.google.com')
  ];
  assert.deepEqual(partitionGoogleCookies(duplicates), {
    cookies: [],
    accountCookiesDropped: ['SID']
  });

  assert.deepEqual(partitionGoogleCookies([]), { cookies: [], accountCookiesDropped: [] });
  assert.deepEqual(partitionGoogleCookies(null), { cookies: [], accountCookiesDropped: [] });
});

test('writeCookieFileAtomically writes JSON, replaces it, and leaves no temp files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gagent-auth-test-'));
  try {
    const dataDir = path.join(root, '.gagent');
    const cookieFile = path.join(dataDir, 'cookies.json');
    const payload = {
      savedAt: '2026-12-10T00:00:00.000Z',
      source: 'auth-chrome',
      accountCookiesDropped: ['SID'],
      cookies: [makeCookie('NID', '.google.com', 'anonymous-nid')]
    };

    writeCookieFileAtomically(cookieFile, payload);
    assert.deepEqual(JSON.parse(fs.readFileSync(cookieFile, 'utf8')), payload);
    assert.deepEqual(fs.readdirSync(dataDir), ['cookies.json']);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cookieFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
    }

    const replacement = { savedAt: '2026-12-10T00:01:00.000Z', cookies: [] };
    writeCookieFileAtomically(cookieFile, replacement);
    assert.deepEqual(JSON.parse(fs.readFileSync(cookieFile, 'utf8')), replacement);
    assert.deepEqual(fs.readdirSync(dataDir), ['cookies.json']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('waitForChromeEndpoint fast-fails when getSpawnError reports an error', async () => {
  const expected = new Error('spawn ENOENT');
  let spawnError = null;
  let polls = 0;
  const started = Date.now();

  await assert.rejects(
    () =>
      waitForChromeEndpoint('http://127.0.0.1:9333/json/version', 20000, {
        getSpawnError: () => spawnError,
        poll: async () => {
          polls += 1;
          if (polls === 1) spawnError = expected;
          throw new Error('connection refused');
        }
      }),
    (err) => err === expected
  );

  assert.equal(polls, 1);
  assert.ok(Date.now() - started < 1000, 'should fail fast without waiting for full timeout');
});

test('waitForChromeEndpoint returns endpoint data when poll succeeds before timeout', async () => {
  let polls = 0;
  const info = await waitForChromeEndpoint('http://127.0.0.1:9333/json/version', 5000, {
    getSpawnError: () => null,
    poll: async () => {
      polls += 1;
      if (polls < 2) throw new Error('not ready yet');
      return { webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/1' };
    }
  });

  assert.equal(polls, 2);
  assert.equal(info.webSocketDebuggerUrl, 'ws://127.0.0.1:9333/devtools/browser/1');
});

test('appendBoundedOutput preserves trailing NDJSON events when output exceeds maxBytes', () => {
  const fillerLine = `${JSON.stringify({ type: 'message', content: 'x'.repeat(200) })}\n`;
  const trailingEvent = { type: 'result', status: 'success', stats: { tool_calls: 2 } };
  const trailingLine = `${JSON.stringify(trailingEvent)}\n`;

  let out = '';
  for (let i = 0; i < 20; i += 1) {
    out = appendBoundedOutput(out, Buffer.from(fillerLine, 'utf8'), 1024, 512);
  }
  out = appendBoundedOutput(out, Buffer.from(trailingLine, 'utf8'), 1024, 512);

  assert.ok(Buffer.byteLength(out, 'utf8') <= 1024);
  assert.ok(Buffer.byteLength(out, 'utf8') <= 512 + Buffer.byteLength(trailingLine, 'utf8'));
  const { events, invalid } = parseNdjson(out);
  assert.equal(invalid, 0);
  assert.deepEqual(events.at(-1), trailingEvent);
});
