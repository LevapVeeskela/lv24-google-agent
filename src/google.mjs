import { CookieJar, fetchFollow } from './http.mjs';
import { parseAnswer, parseTokens } from './html.mjs';

const GOOGLE = 'https://www.google.com';

export class GoogleRefusedError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'GoogleRefusedError';
    this.details = details;
  }
}

function pageTitle(html) {
  const match = html.match(/<title>([^<]*)<\/title>/i);
  return match ? match[1] : '(no title)';
}

export function buildFolwrUrl({ prompt, tokens, lang = 'ru' }) {
  const url = new URL(`${GOOGLE}/async/folwr`);
  const params = {
    srtst: tokens.srtst,
    garc: tokens.garc,
    mlro: tokens.mlro,
    mlros: tokens.mlros,
    ei: tokens.ei,
    q: prompt,
    yv: '3',
    hl: lang,
    udm: '50',
    stkp: '0',
    cs: '0',
    category: 'search-201',
    async: `_fmt:adl,_xsrf:${tokens.xsrf}`
  };
  for (const [key, value] of Object.entries(params)) {
    if (value != null) url.searchParams.set(key, value);
  }
  return url;
}

/**
 * Ask Google AI Mode (udm=50) without a browser.
 *
 * The flow mirrors what the page does on a direct q= navigation:
 *   1. GET /search?q=...&udm=50  -> server-rendered shell + tokens
 *   2. GET /async/folwr?...      -> HTML fragment containing the answer
 *   3. Extract [data-subtree*="aimfl"] text
 */
export async function ask(prompt, { cookies, lang = 'ru', timeoutMs = 60000 } = {}) {
  if (!prompt || !prompt.trim()) throw new Error('Prompt is empty');
  const jar = cookies instanceof CookieJar ? cookies : new CookieJar(cookies ?? []);
  const started = Date.now();

  const pageUrl = `${GOOGLE}/search?q=${encodeURIComponent(prompt)}&udm=50&hl=${encodeURIComponent(lang)}`;
  const page = await fetchFollow(pageUrl, {
    jar,
    timeoutMs,
    headers: {
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
    }
  });
  const pageHtml = page.buf.toString('utf8');
  const tokens = parseTokens(pageHtml);

  if (!tokens.srtst || !tokens.garc || !tokens.xsrf) {
    throw new GoogleRefusedError(
      'Google did not return AI Mode tokens. The session likely needs fresh consent/cookies or hit a bot check.',
      {
        stage: 'page',
        status: page.response.status,
        title: pageTitle(pageHtml),
        url: page.url,
        cookieNames: jar.toJSON().map((c) => c.name)
      }
    );
  }

  const folwrUrl = buildFolwrUrl({ prompt, tokens, lang });
  const folwr = await fetchFollow(folwrUrl.href, {
    jar,
    timeoutMs,
    headers: {
      referer: `${GOOGLE}/`,
      'x-sg-e': '2,isrpe=1,hcs=1'
    }
  });
  const html = folwr.buf.toString('utf8');

  if (folwr.response.status !== 200 || !html.includes('aimfl')) {
    throw new GoogleRefusedError('Google returned no AI Mode answer.', {
      stage: 'folwr',
      status: folwr.response.status,
      bytes: folwr.buf.length,
      title: pageTitle(html),
      url: folwrUrl.href
    });
  }

  const answer = parseAnswer(html);
  if (!answer) {
    throw new GoogleRefusedError('AI Mode answer was empty after parsing.', {
      stage: 'parse',
      status: folwr.response.status,
      bytes: folwr.buf.length
    });
  }

  return {
    answer,
    elapsedMs: Date.now() - started,
    pageUrl: page.url,
    folwrUrl: folwrUrl.href,
    html
  };
}
