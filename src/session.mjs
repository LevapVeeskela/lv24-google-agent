import { CookieJar, fetchFollow } from './http.mjs';
import { hasAnswer, parseAnswer, parseTokens } from './html.mjs';
import { GoogleRefusedError } from './google.mjs';

const GOOGLE = 'https://www.google.com';
const PAGE_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
const FOLIF_HEADERS = {
  referer: `${GOOGLE}/`,
  'x-sg-e': '2,isrpe=1,hcs=1'
};

/**
 * The conversation state (elrc/mstk) was rejected by Google.
 * The caller should start a new session or fall back to stateless `ask`.
 */
export class SessionExpiredError extends Error {
  constructor(message = 'Google rejected the AI Mode conversation state.', details = {}) {
    super(message);
    this.name = 'SessionExpiredError';
    this.code = 'session-expired';
    this.details = details;
  }
}

function textPrompt(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Pure: pull the `folif` conversation tokens out of the AI Mode page shell.
 * The folwr/folif answer fragments do not contain these attributes.
 */
export function extractFolifTokens(html) {
  const source = String(html ?? '');
  const pick = (pattern) => {
    const match = source.match(pattern);
    return match ? match[1] : null;
  };
  return {
    elrc: pick(/data-elrc="([^"]+)"/),
    folifXsrf: pick(/data-xsrf-folif-token="([^"]+)"/)
  };
}

/**
 * Pure: the conversation handle for the next turn is the last `data-mstk`
 * in document order (the page's own helper picks the last match).
 */
export function extractMstk(html) {
  const matches = [...String(html ?? '').matchAll(/data-mstk="([^"]+)"/g)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

/**
 * Pure: build the `/async/folif` URL.
 * Turn 1 has no `mstk` (and no cs/csuir); follow-ups add them.
 */
export function buildFolifUrl({ prompt, tokens, lang = 'ru', mstk = null }) {
  const question = textPrompt(prompt);
  if (!question) throw new Error('Prompt is empty');
  if (!tokens || typeof tokens !== 'object') throw new Error('Folif tokens are required');

  const missing = [];
  if (!tokens.srtst) missing.push('srtst');
  if (!tokens.ei) missing.push('ei');
  if (!tokens.elrc) missing.push('elrc');
  if (!tokens.folifXsrf) missing.push('folifXsrf');
  if (missing.length) throw new Error(`Missing folif tokens: ${missing.join(', ')}`);

  const url = new URL(`${GOOGLE}/async/folif`);
  const params = {
    srtst: tokens.srtst,
    ei: tokens.ei,
    q: question,
    elrc: tokens.elrc,
    yv: '3',
    hl: lang,
    udm: '50'
  };
  if (mstk) {
    params.mstk = mstk;
    params.cs = '0';
    params.csuir = '0';
  }
  params.async = `_fmt:adl,_xsrf:${tokens.folifXsrf}`;

  for (const [key, value] of Object.entries(params)) {
    if (value != null) url.searchParams.set(key, value);
  }
  return url;
}

function assertFetchResult(result, stage) {
  if (!result || !result.response || !Buffer.isBuffer(result.buf)) {
    throw new GoogleRefusedError('Google returned an unexpected response.', { stage });
  }
}

function refusal(message, { stage, result, html, extra = {} }) {
  return new GoogleRefusedError(message, {
    stage,
    status: result?.response?.status,
    bytes: result?.buf?.length,
    ...extra
  });
}

async function fetchFolif(url, { jar, timeoutMs, fetcher }) {
  return fetcher(url, {
    jar,
    timeoutMs,
    headers: FOLIF_HEADERS
  });
}

/**
 * Open a stateful chat session and answer the first prompt via `folif`.
 *
 * 1. GET /search?q=...&udm=50 -> shell tokens (elrc, folif xsrf, srtst, ei)
 * 2. GET /async/folif          -> first answer + data-mstk conversation token
 *
 * The returned session contains tokens. Never log the session object.
 *
 * @param {string} firstPrompt
 * @param {object} [options]
 * @param {CookieJar|Array} [options.cookies]
 * @param {string} [options.lang]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetcher] test seam, defaults to fetchFollow
 * @returns {Promise<{answer: string, srtst: string, ei: string, elrc: string,
 *   folifXsrf: string, mstk: string|null, lang: string, cookieJar: CookieJar,
 *   turn: number}>}
 */
export async function openSession(firstPrompt, {
  cookies,
  lang = 'ru',
  timeoutMs = 60000,
  fetcher = fetchFollow
} = {}) {
  const prompt = textPrompt(firstPrompt);
  if (!prompt) throw new Error('Prompt is empty');

  const jar = cookies instanceof CookieJar ? cookies : new CookieJar(cookies ?? []);
  const pageUrl = `${GOOGLE}/search?q=${encodeURIComponent(prompt)}&udm=50&hl=${encodeURIComponent(lang)}`;
  const page = await fetcher(pageUrl, {
    jar,
    timeoutMs,
    headers: { accept: PAGE_ACCEPT }
  });
  assertFetchResult(page, 'page');
  const pageHtml = page.buf.toString('utf8');

  const tokens = parseTokens(pageHtml);
  const folifTokens = extractFolifTokens(pageHtml);
  const missing = [];
  if (!tokens.srtst) missing.push('srtst');
  if (!tokens.ei) missing.push('ei');
  if (!folifTokens.elrc) missing.push('elrc');
  if (!folifTokens.folifXsrf) missing.push('folifXsrf');
  if (missing.length) {
    throw refusal('Google did not return AI Mode chat tokens. Refresh cookies or resolve the bot check.', {
      stage: 'page',
      result: page,
      html: pageHtml,
      extra: { missing, cookieNames: jar.toJSON().map((cookie) => cookie.name) }
    });
  }

  const url = buildFolifUrl({
    prompt,
    lang,
    tokens: { ...tokens, ...folifTokens }
  });
  const result = await fetchFolif(url.href, { jar, timeoutMs, fetcher });
  assertFetchResult(result, 'folif');
  const html = result.buf.toString('utf8');

  if (result.response.status === 429 || String(result.url ?? '').includes('/sorry')) {
    throw refusal('Google returned a bot check. Stop and refresh the session before retrying.', {
      stage: 'bot-check',
      result,
      html
    });
  }
  if (result.response.status !== 200 || !hasAnswer(html)) {
    throw refusal('Google returned no AI Mode answer for the first turn.', {
      stage: 'folif',
      result,
      html
    });
  }

  const answer = parseAnswer(html);
  if (!answer) {
    throw refusal('AI Mode answer was empty after parsing.', {
      stage: 'parse',
      result,
      html
    });
  }

  return {
    answer,
    srtst: tokens.srtst,
    ei: tokens.ei,
    elrc: folifTokens.elrc,
    folifXsrf: folifTokens.folifXsrf,
    mstk: extractMstk(html),
    lang,
    cookieJar: jar,
    turn: 1
  };
}

/**
 * Send the next message in an existing chat session.
 * Mutates `session` (mstk, turn) and returns the updated session.
 * On HTTP 400 the conversation token is stale: throws SessionExpiredError
 * and leaves the session unchanged.
 *
 * @param {object} session produced by openSession (or an earlier followUp)
 * @param {string} prompt
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetcher] test seam, defaults to fetchFollow
 * @returns {Promise<{answer: string, session: object}>}
 */
export async function followUp(session, prompt, {
  timeoutMs = 60000,
  fetcher = fetchFollow
} = {}) {
  if (!session || typeof session !== 'object') throw new Error('Session is required');
  const question = textPrompt(prompt);
  if (!question) throw new Error('Prompt is empty');
  if (!session.mstk) {
    throw new Error('Session has no conversation token (mstk). Start a new session.');
  }
  if (!(session.cookieJar instanceof CookieJar)) {
    throw new Error('Session has no cookie jar. Start a new session.');
  }

  const url = buildFolifUrl({
    prompt: question,
    tokens: session,
    lang: session.lang ?? 'ru',
    mstk: session.mstk
  });
  const result = await fetchFolif(url.href, {
    jar: session.cookieJar,
    timeoutMs,
    fetcher
  });
  assertFetchResult(result, 'folif');
  const html = result.buf.toString('utf8');
  const status = result.response.status;

  if (status === 400) {
    throw new SessionExpiredError(
      'Google rejected the conversation state (HTTP 400). Start a new session or fall back to ask.',
      { stage: 'folif', status, bytes: result.buf.length }
    );
  }
  if (status === 429 || String(result.url ?? '').includes('/sorry')) {
    throw refusal('Google returned a bot check. Stop and refresh the session before retrying.', {
      stage: 'bot-check',
      result,
      html
    });
  }
  if (status !== 200 || !hasAnswer(html)) {
    throw refusal('Google returned no AI Mode answer.', {
      stage: 'folif',
      result,
      html
    });
  }

  const answer = parseAnswer(html);
  if (!answer) {
    throw refusal('AI Mode answer was empty after parsing.', {
      stage: 'parse',
      result,
      html
    });
  }

  const nextMstk = extractMstk(html);
  if (nextMstk) session.mstk = nextMstk;
  session.turn = (Number.isFinite(session.turn) ? session.turn : 1) + 1;

  return { answer, session };
}
