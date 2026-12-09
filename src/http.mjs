import fs from 'node:fs';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export class CookieJar {
  constructor(cookies = []) {
    this.map = new Map();
    for (const cookie of cookies) this.set(cookie);
  }

  static fromFile(file) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(raw) ? raw : raw.cookies;
    if (!Array.isArray(list)) throw new Error(`Invalid cookie file: ${file}`);
    return new CookieJar(list);
  }

  set(cookie) {
    if (!cookie?.name || cookie.value == null) return;
    this.map.set(cookie.name, {
      name: cookie.name,
      value: String(cookie.value),
      domain: cookie.domain ?? '.google.com',
      path: cookie.path ?? '/',
      secure: cookie.secure ?? true,
      httpOnly: cookie.httpOnly ?? false,
      expires: cookie.expires ?? -1
    });
  }

  get size() {
    return this.map.size;
  }

  header() {
    return [...this.map.values()].map((c) => `${c.name}=${c.value}`).join('; ');
  }

  toJSON() {
    return [...this.map.values()];
  }

  absorb(response) {
    const list = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const raw of list) {
      const first = raw.split(';')[0];
      const index = first.indexOf('=');
      if (index <= 0) continue;
      const name = first.slice(0, index).trim();
      const value = first.slice(index + 1).trim();
      const prev = this.map.get(name);
      this.map.set(name, {
        name,
        value,
        domain: prev?.domain ?? '.google.com',
        path: prev?.path ?? '/',
        secure: prev?.secure ?? true,
        httpOnly: prev?.httpOnly ?? false,
        expires: prev?.expires ?? -1
      });
    }
  }
}

/**
 * Fetch a URL with a cookie jar, following redirects manually so Set-Cookie
 * headers from every hop are retained.
 */
export async function fetchFollow(url, { jar, headers = {}, timeoutMs = 60000 } = {}) {
  let current = url;
  for (let hop = 0; hop < 6; hop += 1) {
    const requestHeaders = {
      'user-agent': DEFAULT_UA,
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      ...headers
    };
    if (jar?.size) requestHeaders.cookie = jar.header();
    const response = await fetch(current, {
      redirect: 'manual',
      headers: requestHeaders,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (jar) jar.absorb(response);
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, current).href;
      continue;
    }
    return {
      response,
      buf: Buffer.from(await response.arrayBuffer()),
      url: current
    };
  }
  throw new Error(`Too many redirects for ${url}`);
}

export function decodeHtmlEntities(value) {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}
