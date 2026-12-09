import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CookieJar, decodeHtmlEntities, fetchFollow, redactUrl } from '../src/http.mjs';

/**
 * Start a local HTTP server on an ephemeral port. Pass null as host to bind
 * all interfaces (IPv6 dual-stack) so both 127.0.0.1 and localhost reach it.
 */
async function listen(handler, host = '127.0.0.1') {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    const ready = () => {
      server.off('error', reject);
      resolve();
    };
    if (host) server.listen(0, host, ready);
    else server.listen(0, ready);
  });
  const { port } = server.address();
  return {
    base: `http://${host ?? '127.0.0.1'}:${port}`,
    port,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gagent-http-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Fake fetch Response with Set-Cookie headers, for absorb unit tests. */
function cookieResponse(...setCookies) {
  const headers = new Headers();
  for (const value of setCookies) headers.append('set-cookie', value);
  return { headers };
}

test('CookieJar set/header/toJSON apply defaults', () => {
  const jar = new CookieJar([
    { name: 'SID', value: 'abc' },
    { name: 'NID', value: 42 }
  ]);
  assert.equal(jar.size, 2);
  assert.equal(jar.header(), 'SID=abc; NID=42');
  assert.deepEqual(jar.toJSON(), [
    {
      name: 'SID',
      value: 'abc',
      domain: '.google.com',
      path: '/',
      secure: true,
      httpOnly: false,
      expires: -1
    },
    {
      name: 'NID',
      value: '42',
      domain: '.google.com',
      path: '/',
      secure: true,
      httpOnly: false,
      expires: -1
    }
  ]);
});

test('CookieJar keeps explicit metadata', () => {
  const jar = new CookieJar();
  jar.set({
    name: 'SID',
    value: 'v',
    domain: '.example.com',
    path: '/p',
    secure: false,
    httpOnly: true,
    expires: 123
  });
  assert.deepEqual(jar.toJSON(), [
    {
      name: 'SID',
      value: 'v',
      domain: '.example.com',
      path: '/p',
      secure: false,
      httpOnly: true,
      expires: 123
    }
  ]);
});

test('CookieJar replaces a duplicate name in place', () => {
  const jar = new CookieJar([
    { name: 'A', value: '1' },
    { name: 'B', value: '2' }
  ]);
  jar.set({ name: 'A', value: '3' });
  assert.equal(jar.size, 2);
  assert.equal(jar.header(), 'A=3; B=2');
  assert.deepEqual(
    jar.toJSON().map((c) => [c.name, c.value]),
    [
      ['A', '3'],
      ['B', '2']
    ]
  );
});

test('CookieJar ignores cookies without a name or value', () => {
  const jar = new CookieJar();
  jar.set(null);
  jar.set({});
  jar.set({ name: 'x' });
  jar.set({ name: '', value: '1' });
  jar.set({ value: '1' });
  assert.equal(jar.size, 0);
  assert.equal(jar.header(), '');
  assert.deepEqual(jar.toJSON(), []);
});

test('CookieJar.absorb parses Set-Cookie name=value pairs', () => {
  const headers = new Headers();
  headers.append('set-cookie', 'sid=1; Path=/; Secure; HttpOnly');
  headers.append('set-cookie', 'eq=a=b; Path=/');
  headers.append('set-cookie', 'noseparator');
  headers.append('set-cookie', '=leading');
  headers.append('set-cookie', '  spaced = padded ; Path=/');
  const jar = new CookieJar();
  jar.absorb({ headers });

  assert.equal(jar.size, 3);
  assert.deepEqual(
    jar.toJSON().map((c) => [c.name, c.value]),
    [
      ['sid', '1'],
      ['eq', 'a=b'],
      ['spaced', 'padded']
    ]
  );
  assert.equal(jar.header(), 'sid=1; eq=a=b; spaced=padded');
  assert.deepEqual(jar.toJSON()[1], {
    name: 'eq',
    value: 'a=b',
    domain: '.google.com',
    path: '/',
    secure: true,
    httpOnly: false,
    expires: -1
  });
});

test('CookieJar.absorb merges attributes with existing cookie metadata', () => {
  const futureExpires = Math.floor(Date.now() / 1000) + 3600;
  const jar = new CookieJar([
    {
      name: 'keep',
      value: 'old',
      domain: '.example.com',
      path: '/p',
      secure: false,
      httpOnly: true,
      expires: futureExpires
    },
    {
      name: 'keep2',
      value: 'old',
      domain: '.example.com',
      path: '/p',
      secure: false,
      httpOnly: true,
      expires: futureExpires
    }
  ]);
  const headers = new Headers();
  headers.append('set-cookie', 'keep=new; Path=/; Secure');
  headers.append('set-cookie', 'keep2=next');
  jar.absorb({ headers });
  assert.deepEqual(jar.toJSON(), [
    {
      name: 'keep',
      value: 'new',
      domain: '.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      expires: futureExpires
    },
    {
      name: 'keep2',
      value: 'next',
      domain: '.example.com',
      path: '/p',
      secure: false,
      httpOnly: true,
      expires: futureExpires
    }
  ]);
});

test('CookieJar.headerFor scopes cookies by domain and path', () => {
  const jar = new CookieJar([
    { name: 'g', value: '1', domain: '.google.com', path: '/' },
    { name: 'h', value: '2', domain: 'localhost', path: '/', secure: false },
    { name: 'p', value: '3', domain: 'localhost', path: '/app', secure: false },
    { name: 'x', value: '4', domain: 'example.com', path: '/', secure: false }
  ]);
  assert.equal(jar.headerFor('https://www.google.com/search'), 'g=1');
  assert.equal(jar.headerFor('https://google.com/'), 'g=1');
  assert.equal(jar.headerFor('https://notgoogle.com/'), '');
  assert.equal(jar.headerFor('https://evilgoogle.com/'), '');
  assert.equal(jar.headerFor('http://localhost:3000/'), 'h=2');
  assert.equal(jar.headerFor('http://localhost:3000/app'), 'h=2; p=3');
  assert.equal(jar.headerFor('http://localhost:3000/app/deep/page'), 'h=2; p=3');
  assert.equal(jar.headerFor('http://localhost:3000/application'), 'h=2');
  assert.equal(jar.headerFor('http://example.com/'), 'x=4');
  assert.equal(jar.headerFor('https://example.com/'), 'x=4');
  assert.equal(jar.headerFor('not a url'), '');
  assert.equal(jar.header(), 'g=1; h=2; p=3; x=4');
});

test('CookieJar.headerFor drops expired cookies and skips Secure over http', () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const jar = new CookieJar([
    {
      name: 'keep',
      value: '1',
      domain: 'example.com',
      path: '/',
      secure: true,
      expires: nowSeconds + 3600
    },
    {
      name: 'stale',
      value: '2',
      domain: 'example.com',
      path: '/',
      secure: false,
      expires: nowSeconds - 60
    },
    {
      name: 'session',
      value: '3',
      domain: 'example.com',
      path: '/',
      secure: false,
      expires: -1
    }
  ]);
  assert.equal(jar.headerFor('https://example.com/'), 'keep=1; session=3');
  assert.equal(jar.headerFor('http://example.com/'), 'session=3');
  assert.equal(jar.size, 3);
});

test('CookieJar.absorb is a no-op without getSetCookie', () => {
  const jar = new CookieJar([{ name: 'a', value: '1' }]);
  jar.absorb({ headers: { getSetCookie: undefined, get: () => null } });
  assert.equal(jar.header(), 'a=1');
});

test('CookieJar.absorb parses Set-Cookie attributes', () => {
  const jar = new CookieJar();
  const headers = new Headers();
  headers.append(
    'set-cookie',
    'sid=1; Domain=.example.com; Path=/app; Secure; HttpOnly; Max-Age=3600'
  );
  headers.append('set-cookie', 'exp=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT');
  const now = Date.now() / 1000;
  jar.absorb({ headers }, 'https://www.example.com/login/page');
  const byName = Object.fromEntries(jar.toJSON().map((c) => [c.name, c]));
  assert.equal(byName.sid.domain, '.example.com');
  assert.equal(byName.sid.path, '/app');
  assert.equal(byName.sid.secure, true);
  assert.equal(byName.sid.httpOnly, true);
  assert.ok(Math.abs(byName.sid.expires - (now + 3600)) < 60);
  assert.equal(byName.exp.domain, 'www.example.com');
  assert.equal(byName.exp.path, '/login');
  assert.equal(byName.exp.expires, Date.parse('Wed, 21 Oct 2037 07:28:00 GMT') / 1000);
});

test('CookieJar.absorb defaults a host-only cookie from the response URL', () => {
  const jar = new CookieJar();
  const headers = new Headers();
  headers.append('set-cookie', 'local=1');
  jar.absorb({ headers }, 'http://localhost:8080/deep/page');
  assert.deepEqual(jar.toJSON(), [
    {
      name: 'local',
      value: '1',
      domain: 'localhost',
      path: '/deep',
      secure: false,
      httpOnly: false,
      expires: -1
    }
  ]);
  assert.equal(jar.headerFor('http://localhost:8080/deep/next'), 'local=1');
  assert.equal(jar.headerFor('https://localhost:8080/deep/next'), 'local=1');
  assert.equal(jar.headerFor('http://other-host:8080/deep/next'), '');
});

test('CookieJar.absorb accepts a Domain attribute that matches the host', () => {
  const jar = new CookieJar();
  jar.absorb(cookieResponse('sid=1; Domain=.google.com; Path=/'), 'https://www.google.com/search');
  assert.equal(jar.toJSON()[0].domain, '.google.com');
  assert.equal(jar.headerFor('https://www.google.com/x'), 'sid=1');
  assert.equal(jar.headerFor('https://accounts.google.com/x'), 'sid=1');
});

test('CookieJar.absorb normalizes a dotless matching Domain', () => {
  const jar = new CookieJar();
  jar.absorb(cookieResponse('wid=1; Domain=google.com; Path=/'), 'https://www.google.com/');
  assert.equal(jar.toJSON()[0].domain, '.google.com');
  assert.equal(jar.headerFor('https://www.google.com/x'), 'wid=1');
});

test('CookieJar.absorb rejects a foreign Domain without touching existing cookies', () => {
  const jar = new CookieJar([{ name: 'sid', value: 'old', domain: '.google.com', path: '/' }]);
  jar.absorb(cookieResponse('sid=evil; Domain=evil.com; Path=/'), 'https://www.google.com/');
  assert.equal(jar.size, 1);
  assert.equal(jar.header(), 'sid=old');
  assert.equal(jar.headerFor('https://www.google.com/'), 'sid=old');
});

test('CookieJar.absorb rejects public-suffix Domain attributes', () => {
  const jar = new CookieJar();
  jar.absorb(
    cookieResponse(
      'tld=1; Domain=com',
      'tld2=1; Domain=.com',
      'sld=1; Domain=co.uk',
      'sld2=1; Domain=.co.uk'
    ),
    'https://www.google.co.uk/'
  );
  assert.equal(jar.size, 0);
});

test('CookieJar.absorb rejects malformed Domain attributes', () => {
  const jar = new CookieJar();
  jar.absorb(
    cookieResponse(
      'b=1; Domain=.',
      'c=1; Domain=google..com',
      'd=1; Domain=-google.com',
      'e=1; Domain=127.0.0.1'
    ),
    'https://www.google.com/'
  );
  assert.equal(jar.size, 0);
});

test('CookieJar.absorb drops cookies expired by Max-Age or Expires', () => {
  const jar = new CookieJar([
    { name: 'gone', value: '1' },
    { name: 'gone2', value: '2' }
  ]);
  const headers = new Headers();
  headers.append('set-cookie', 'gone=; Max-Age=0; Path=/');
  headers.append('set-cookie', 'gone2=; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  jar.absorb({ headers }, 'https://www.google.com/');
  assert.equal(jar.size, 0);
  assert.equal(jar.header(), '');
});

test('CookieJar.fromFile reads an array file', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'cookies.json');
    await fs.writeFile(
      file,
      JSON.stringify([
        { name: 'SID', value: 'abc' },
        { name: 'NID', value: 'nid', domain: '.example.com' }
      ]),
      'utf8'
    );
    const jar = CookieJar.fromFile(file);
    assert.equal(jar.size, 2);
    assert.equal(jar.header(), 'SID=abc; NID=nid');
    assert.equal(jar.toJSON()[1].domain, '.example.com');
  });
});

test('CookieJar.fromFile reads a { cookies } file', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'cookies.json');
    await fs.writeFile(
      file,
      JSON.stringify({ cookies: [{ name: 'SID', value: 'xyz' }] }),
      'utf8'
    );
    const jar = CookieJar.fromFile(file);
    assert.equal(jar.size, 1);
    assert.equal(jar.header(), 'SID=xyz');
    assert.equal(jar.toJSON()[0].path, '/');
  });
});

test('CookieJar.fromFile rejects a file without a cookie list', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'cookies.json');
    await fs.writeFile(file, JSON.stringify({ cookies: {} }), 'utf8');
    assert.throws(() => CookieJar.fromFile(file), /Invalid cookie file/);
    await fs.writeFile(file, '"not-a-list"', 'utf8');
    assert.throws(() => CookieJar.fromFile(file), /Invalid cookie file/);
  });
});

test('redactUrl keeps parameter names and masks every value', () => {
  assert.equal(
    redactUrl(
      'https://www.google.com/async/folwr?srtst=SECRET&ei=EI&q=%D0%BF%D1%80%D0%B8&srtst=again'
    ),
    'https://www.google.com/async/folwr?srtst=<redacted>&ei=<redacted>&q=<redacted>&srtst=<redacted>'
  );
  assert.equal(redactUrl('https://example.com:8443/path'), 'https://example.com:8443/path');
  assert.equal(redactUrl('https://example.com/path?'), 'https://example.com/path');
  assert.equal(redactUrl('https://example.com/path?flag'), 'https://example.com/path?flag=<redacted>');
  assert.equal(
    redactUrl(new URL('https://example.com/p?x=1#frag')),
    'https://example.com/p?x=<redacted>'
  );
  assert.equal(redactUrl('not a url?token=SECRET'), 'not a url');
});

test('fetchFollow returns the body of a plain 200 response', async () => {
  const seen = [];
  const srv = await listen((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('привет');
  });
  try {
    const out = await fetchFollow(`${srv.base}/plain`, {
      jar: new CookieJar(),
      headers: { 'x-test': 'yes' }
    });
    assert.equal(out.response.status, 200);
    assert.ok(Buffer.isBuffer(out.buf));
    assert.equal(out.buf.toString('utf8'), 'привет');
    assert.equal(out.url, `${srv.base}/plain`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cookie, undefined);
    assert.equal(seen[0]['x-test'], 'yes');
    assert.match(seen[0]['user-agent'], /Chrome/);
  } finally {
    await srv.close();
  }
});

test('fetchFollow forwards a first-hop Set-Cookie to the next hop', async () => {
  const seen = [];
  const srv = await listen((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie });
    if (req.url === '/start') {
      res.writeHead(302, {
        Location: '/final',
        'Set-Cookie': ['session=abc; Path=/; HttpOnly']
      });
      res.end();
      return;
    }
    res.writeHead(200, { 'Set-Cookie': ['later=1; Path=/'] });
    res.end('done');
  });
  try {
    const jar = new CookieJar();
    const out = await fetchFollow(`${srv.base}/start`, { jar });
    assert.equal(out.response.status, 200);
    assert.equal(out.buf.toString('utf8'), 'done');
    assert.equal(out.url, `${srv.base}/final`);
    assert.deepEqual(seen, [
      { url: '/start', cookie: undefined },
      { url: '/final', cookie: 'session=abc' }
    ]);
    assert.equal(jar.header(), 'session=abc; later=1');
  } finally {
    await srv.close();
  }
});

test('fetchFollow resolves a relative Location against the current URL', async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/base/start') {
      res.writeHead(302, { Location: 'next' });
      res.end();
      return;
    }
    if (req.url === '/base/next') {
      res.writeHead(200);
      res.end('relative-ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  try {
    const out = await fetchFollow(`${srv.base}/base/start`);
    assert.equal(out.response.status, 200);
    assert.equal(out.url, `${srv.base}/base/next`);
    assert.equal(out.buf.toString('utf8'), 'relative-ok');
  } finally {
    await srv.close();
  }
});

test('fetchFollow does not send cookies across hosts on redirect', async () => {
  const seen = [];
  const target = await listen((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie });
    res.writeHead(200);
    res.end('cross-host');
  }, null);
  const start = await listen((req, res) => {
    res.writeHead(302, {
      Location: `http://localhost:${target.port}/final`,
      'Set-Cookie': ['scoped=1; Path=/']
    });
    res.end();
  });
  try {
    const jar = new CookieJar();
    const out = await fetchFollow(`${start.base}/start`, { jar });
    assert.equal(out.buf.toString('utf8'), 'cross-host');
    assert.equal(out.url, `http://localhost:${target.port}/final`);
    assert.equal(jar.headerFor(`${start.base}/next`), 'scoped=1');
    assert.equal(jar.headerFor(`http://localhost:${target.port}/final`), '');
    assert.deepEqual(seen, [{ url: '/final', cookie: undefined }]);
  } finally {
    await start.close();
    await target.close();
  }
});

test('fetchFollow returns a redirect response without Location', async () => {
  const srv = await listen((req, res) => {
    res.writeHead(302);
    res.end('no location');
  });
  try {
    const out = await fetchFollow(`${srv.base}/nowhere`);
    assert.equal(out.response.status, 302);
    assert.equal(out.url, `${srv.base}/nowhere`);
    assert.equal(out.buf.toString('utf8'), 'no location');
  } finally {
    await srv.close();
  }
});

test('fetchFollow fails after too many redirects without leaking query values', async () => {
  let hits = 0;
  const srv = await listen((req, res) => {
    hits += 1;
    res.writeHead(302, { Location: '/loop' });
    res.end();
  });
  try {
    const start = `${srv.base}/loop?token=super-secret&q=prompt`;
    await assert.rejects(fetchFollow(start), (error) => {
      assert.equal(
        error.message,
        `Too many redirects for ${srv.base}/loop?token=<redacted>&q=<redacted>`
      );
      assert.ok(!error.message.includes('super-secret'));
      return true;
    });
    assert.equal(hits, 6);
  } finally {
    await srv.close();
  }
});

test('fetchFollow redacts the URL when a redirect target is invalid', async () => {
  const srv = await listen((req, res) => {
    res.writeHead(302, { Location: 'http://[invalid' });
    res.end();
  });
  try {
    await assert.rejects(fetchFollow(`${srv.base}/start?token=super-secret`), (error) => {
      assert.equal(error.message, `Invalid redirect from ${srv.base}/start?token=<redacted>`);
      assert.ok(!error.message.includes('super-secret'));
      return true;
    });
  } finally {
    await srv.close();
  }
});

test('fetchFollow ignores a caller-supplied cookie header', async () => {
  const seen = [];
  const srv = await listen((req, res) => {
    seen.push(req.headers.cookie);
    res.writeHead(200);
    res.end('ok');
  });
  try {
    await fetchFollow(`${srv.base}/plain`, { headers: { Cookie: 'leak=1' } });
    const jar = new CookieJar([
      { name: 'j', value: '1', domain: '127.0.0.1', path: '/', secure: false }
    ]);
    await fetchFollow(`${srv.base}/plain`, { jar, headers: { cookie: 'leak=2' } });
    assert.deepEqual(seen, [undefined, 'j=1']);
  } finally {
    await srv.close();
  }
});

test('fetchFollow aborts when the response exceeds timeoutMs', async () => {
  const srv = await listen((req, res) => {
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200);
      res.end('late');
    }, 10000);
    timer.unref?.();
    res.on('close', () => clearTimeout(timer));
  });
  try {
    const startedAt = Date.now();
    await assert.rejects(fetchFollow(`${srv.base}/slow`, { timeoutMs: 25 }), (err) => {
      assert.equal(err.name, 'TimeoutError');
      return true;
    });
    assert.ok(Date.now() - startedAt < 2000, 'abort should fire well before the delayed response');
  } finally {
    await srv.close();
  }
});

test('fetchFollow enforces one timeout budget across redirect hops', async () => {
  let requests = 0;
  const srv = await listen((req, res) => {
    requests += 1;
    const current = requests;
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      if (current < 4) {
        res.writeHead(302, { Location: `/hop${current + 1}` });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('done');
    }, 100);
    timer.unref?.();
    res.on('close', () => clearTimeout(timer));
  });
  try {
    const startedAt = Date.now();
    await assert.rejects(fetchFollow(`${srv.base}/hop1`, { timeoutMs: 150 }), (err) => {
      assert.equal(err.name, 'TimeoutError');
      return true;
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(requests <= 3, `expected the chain to be cut short, saw ${requests} requests`);
    assert.ok(elapsed < 350, `expected the total budget to apply, saw ${elapsed}ms`);
  } finally {
    await srv.close();
  }
});

test('decodeHtmlEntities decodes named entities', () => {
  assert.equal(
    decodeHtmlEntities('a&nbsp;b&amp;c&lt;d&gt;e&quot;f&#39;g'),
    'a b&c<d>e"f\'g'
  );
});

test('decodeHtmlEntities decodes apos', () => {
  assert.equal(decodeHtmlEntities('it&apos;s'), "it's");
});

test('decodeHtmlEntities decodes numeric entities', () => {
  assert.equal(decodeHtmlEntities('&#65;&#66;&#1055;'), 'ABП');
  assert.equal(decodeHtmlEntities('&#39;'), "'");
});

test('decodeHtmlEntities decodes hex numeric entities', () => {
  assert.equal(decodeHtmlEntities('&#x27;&#X41;&#x1F600;'), "'A😀");
});

test('decodeHtmlEntities decodes each entity in a single pass', () => {
  assert.equal(decodeHtmlEntities('&amp;lt;'), '&lt;');
  assert.equal(decodeHtmlEntities('&amp;#39;'), '&#39;');
  assert.equal(decodeHtmlEntities('&amp;amp;'), '&amp;');
});

test('decodeHtmlEntities leaves out-of-range numeric entities literal', () => {
  assert.equal(
    decodeHtmlEntities('&#1114112; &#x110000; &#999999999999999999999;'),
    '&#1114112; &#x110000; &#999999999999999999999;'
  );
  assert.equal(decodeHtmlEntities('&#x10FFFF;'), '\u{10FFFF}');
});

test('decodeHtmlEntities leaves unknown and malformed entities untouched', () => {
  assert.equal(decodeHtmlEntities('&unknown; &#; &#xZZ;'), '&unknown; &#; &#xZZ;');
});
