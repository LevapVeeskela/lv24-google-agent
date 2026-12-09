import fs from 'node:fs';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

const DEFAULT_COOKIE_DOMAIN = '.google.com';

const NAMED_ENTITIES = new Map([
  ['nbsp', ' '],
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"]
]);

const ENTITY_PATTERN = /&(?:(nbsp|amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-f]+));/gi;

// Basic public-suffix deny list: reject Domain attributes that are bare TLDs
// or common multi-label suffixes instead of a registrable domain.
const PUBLIC_SUFFIXES = new Set([
  'com', 'net', 'org', 'io', 'co', 'ru', 'by', 'uk', 'de', 'fr', 'gov', 'edu', 'info', 'biz',
  'dev', 'app', 'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'sch.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au', 'asn.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'ad.jp', 'ed.jp', 'gr.jp', 'lg.jp',
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br', 'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'edu.cn', 'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz', 'co.za', 'org.za', 'net.za',
  'gov.za', 'com.tr', 'net.tr', 'org.tr', 'gov.tr', 'edu.tr', 'com.ua', 'net.ua', 'org.ua',
  'gov.ua', 'edu.ua', 'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.ve', 'com.ec', 'com.uy',
  'co.kr', 'or.kr', 'ne.kr', 'go.kr', 'ac.kr', 'co.in', 'net.in', 'org.in', 'gen.in',
  'firm.in', 'ind.in', 'com.sg', 'net.sg', 'org.sg', 'gov.sg', 'edu.sg', 'com.hk', 'net.hk',
  'org.hk', 'gov.hk', 'edu.hk', 'com.tw', 'net.tw', 'org.tw', 'gov.tw', 'edu.tw'
]);

function toUrl(value) {
  if (value == null) return null;
  if (value instanceof URL) return value;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function defaultPathFor(url) {
  const pathname = url.pathname || '/';
  const lastSlash = pathname.lastIndexOf('/');
  return lastSlash > 0 ? pathname.slice(0, lastSlash) : '/';
}

function domainMatches(cookieDomain, host) {
  if (!cookieDomain) return false;
  const domain = cookieDomain.toLowerCase();
  if (!domain.startsWith('.')) return host === domain;
  const bare = domain.slice(1);
  return host === bare || host.endsWith(`.${bare}`);
}

function pathMatches(cookiePath, requestPath) {
  if (!cookiePath || cookiePath === '/') return true;
  if (requestPath === cookiePath) return true;
  return requestPath.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
}

function isExpiredCookie(expires, nowMs) {
  const seconds = Number(expires);
  return Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= nowMs;
}

/**
 * Validate a server-set Domain attribute. Returns a normalized domain-cookie
 * value (leading dot) or null when the attribute is a public suffix, malformed
 * or not a suffix of the request host.
 */
function validateDomainAttribute(value, requestHost) {
  const bare = value.trim().toLowerCase().replace(/^\./, '');
  if (!bare || bare.startsWith('.') || bare.endsWith('.')) return null;
  const labels = bare.split('.');
  if (labels.length < 2) return null;
  if (labels.some((label) => !label || label.startsWith('-') || label.endsWith('-'))) return null;
  if (labels.every((label) => /^\d+$/.test(label))) return null;
  if (PUBLIC_SUFFIXES.has(bare)) return null;
  if (requestHost && requestHost !== bare && !requestHost.endsWith(`.${bare}`)) return null;
  return `.${bare}`;
}

function omitCookieHeader(headers) {
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'cookie') result[name] = value;
  }
  return result;
}

/**
 * Redact a URL for error messages: keep origin and path, replace every query
 * value with <redacted> so tokens and prompts never reach logs or errors.
 */
export function redactUrl(value) {
  const target = toUrl(value);
  if (!target) {
    const [base] = String(value ?? '').split('?');
    return base;
  }
  const names = [...target.searchParams.keys()].map((name) => `${encodeURIComponent(name)}=<redacted>`);
  const query = names.length ? `?${names.join('&')}` : '';
  return `${target.origin}${target.pathname}${query}`;
}

function parseCookieAttributes(parts) {
  const attributes = {
    domain: undefined,
    path: undefined,
    secure: undefined,
    httpOnly: undefined,
    expiresAt: undefined,
    maxAge: undefined
  };
  for (const part of parts) {
    const index = part.indexOf('=');
    const name = (index === -1 ? part : part.slice(0, index)).trim().toLowerCase();
    const value = index === -1 ? '' : part.slice(index + 1).trim();
    switch (name) {
      case 'domain':
        if (value) attributes.domain = value.toLowerCase();
        break;
      case 'path':
        if (value) attributes.path = value;
        break;
      case 'secure':
        attributes.secure = true;
        break;
      case 'httponly':
        attributes.httpOnly = true;
        break;
      case 'max-age': {
        const seconds = Number(value);
        if (value !== '' && Number.isInteger(seconds)) attributes.maxAge = seconds;
        break;
      }
      case 'expires': {
        const at = Date.parse(value);
        if (Number.isFinite(at)) attributes.expiresAt = at / 1000;
        break;
      }
      default:
        break;
    }
  }
  return attributes;
}

function resolveExpires(attributes, prev, nowSeconds) {
  if (attributes.maxAge != null) return nowSeconds + attributes.maxAge;
  if (attributes.expiresAt != null) return attributes.expiresAt;
  return prev?.expires ?? -1;
}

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
      domain: cookie.domain ?? DEFAULT_COOKIE_DOMAIN,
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

  headerFor(url) {
    const target = toUrl(url);
    if (!target) return '';
    const host = target.hostname.toLowerCase();
    const requestPath = target.pathname || '/';
    const secureContext = target.protocol === 'https:';
    const nowMs = Date.now();
    return [...this.map.values()]
      .filter((cookie) => {
        if (isExpiredCookie(cookie.expires, nowMs)) return false;
        if (cookie.secure && !secureContext) return false;
        return domainMatches(cookie.domain, host) && pathMatches(cookie.path, requestPath);
      })
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
  }

  toJSON() {
    return [...this.map.values()];
  }

  absorb(response, url) {
    const getSetCookie = response?.headers?.getSetCookie;
    if (typeof getSetCookie !== 'function') return;
    const target = toUrl(url);
    const nowSeconds = Date.now() / 1000;
    for (const raw of getSetCookie.call(response.headers)) {
      const [pair, ...rest] = raw.split(';');
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const prev = this.map.get(name);
      const attributes = parseCookieAttributes(rest);
      const expires = resolveExpires(attributes, prev, nowSeconds);
      if (expires !== -1 && expires <= nowSeconds) {
        this.map.delete(name);
        continue;
      }
      let domain;
      if (attributes.domain) {
        domain = validateDomainAttribute(attributes.domain, target?.hostname.toLowerCase());
        if (!domain) continue;
      } else {
        domain = prev?.domain ?? target?.hostname.toLowerCase() ?? DEFAULT_COOKIE_DOMAIN;
      }
      this.map.set(name, {
        name,
        value,
        domain,
        path: attributes.path ?? prev?.path ?? (target ? defaultPathFor(target) : '/'),
        secure: attributes.secure ?? prev?.secure ?? (target ? target.protocol === 'https:' : true),
        httpOnly: attributes.httpOnly ?? prev?.httpOnly ?? false,
        expires
      });
    }
  }
}

/**
 * Fetch a URL with a cookie jar, following redirects manually so Set-Cookie
 * headers from every hop are retained. timeoutMs is a total wall-clock budget
 * shared by all hops, not a per-hop timeout.
 */
export async function fetchFollow(url, { jar, headers = {}, timeoutMs = 60000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;
  for (let hop = 0; hop < 6; hop += 1) {
    const requestHeaders = {
      'user-agent': DEFAULT_UA,
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      ...omitCookieHeader(headers)
    };
    if (jar?.size) {
      const cookie = jar.headerFor(current);
      if (cookie) requestHeaders.cookie = cookie;
    }
    const response = await fetch(current, {
      redirect: 'manual',
      headers: requestHeaders,
      signal
    });
    if (jar) jar.absorb(response, current);
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      try {
        current = new URL(location, current).href;
      } catch (error) {
        throw new Error(`Invalid redirect from ${redactUrl(current)}`, { cause: error });
      }
      continue;
    }
    return {
      response,
      buf: Buffer.from(await response.arrayBuffer()),
      url: current
    };
  }
  throw new Error(`Too many redirects for ${redactUrl(url)}`);
}

export function decodeHtmlEntities(value) {
  return value.replace(ENTITY_PATTERN, (entity, named, decimal, hex) => {
    if (named) return NAMED_ENTITIES.get(named.toLowerCase()) ?? entity;
    const code = decimal != null ? Number(decimal) : Number.parseInt(hex, 16);
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return entity;
    return String.fromCodePoint(code);
  });
}
