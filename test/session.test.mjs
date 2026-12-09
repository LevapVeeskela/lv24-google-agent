import test from 'node:test';
import assert from 'node:assert/strict';
import { CookieJar } from '../src/http.mjs';
import { GoogleRefusedError } from '../src/google.mjs';
import {
  buildFolifUrl,
  extractFolifTokens,
  extractMstk,
  followUp,
  openSession,
  SessionExpiredError
} from '../src/session.mjs';

// Values below are sentinels: they must never appear in error messages.
const S = {
  srtst: 'SRTST_SENTINEL_VALUE',
  ei: 'EI_SENTINEL_VALUE',
  elrc: 'ELRC_SENTINEL_VALUE',
  folifXsrf: 'FOLIF_XSRF_SENTINEL_VALUE',
  cookie: 'COOKIE_SENTINEL_VALUE'
};

function shellHtml({ withFolifTokens = true } = {}) {
  return [
    '<div data-srtst="' + S.srtst + '" data-garc="GARC" data-ei="' + S.ei + '"',
    ' data-lro-token="MLRO" data-lro-signature="MLROS"',
    ' data-xsrf-folwr-token="FOLWR_XSRF"></div>',
    '<div data-ce-elrc="CE_ELRC" data-async-elrc="ASYNC_ELRC"',
    ' data-elrc="' + (withFolifTokens ? S.elrc : '') + '"></div>',
    '<div data-async-folif-xsrf-token="ASYNC_FOLIF_XSRF"',
    ' data-xsrf-folif-token="' + (withFolifTokens ? S.folifXsrf : '') + '"></div>'
  ].join('');
}

function answerHtml(text, mstks = []) {
  const blocks = mstks
    .map((mstk, index) => `<div style="display:none" data-mstk="${mstk}" data-turn="${index}"></div>`)
    .join('');
  return `<div><span data-subtree="aimfl">${text}</span></div>${blocks}`;
}

function sequenceFetcher(routes) {
  const calls = [];
  const fetcher = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const route = routes.shift();
    if (!route) throw new Error(`Unexpected fetch: ${url}`);
    return {
      response: {
        status: route.status ?? 200,
        headers: { getSetCookie: () => [] }
      },
      buf: Buffer.from(route.body ?? '', 'utf8'),
      url: route.finalUrl ?? String(url)
    };
  };
  fetcher.calls = calls;
  return fetcher;
}

function jar() {
  return new CookieJar([{ name: 'AEC', value: S.cookie }]);
}

function leaked(error) {
  const text = `${error?.message ?? ''}\n${JSON.stringify(error?.details ?? {})}`;
  return Object.values(S).filter((value) => text.includes(value));
}

function assertNoLeak(error) {
  const found = leaked(error);
  assert.deepEqual(found, [], `error leaked sentinel values: ${found.join(', ')}`);
  return true;
}

// --- URL building -----------------------------------------------------------

test('buildFolifUrl: first turn has no mstk/cs/csuir and packs async', () => {
  const url = buildFolifUrl({
    prompt: 'Сколько будет 2+2?',
    tokens: { srtst: 's1', ei: 'e1', elrc: 'l1', folifXsrf: 'x1' }
  });

  assert.equal(`${url.origin}${url.pathname}`, 'https://www.google.com/async/folif');
  assert.equal(url.searchParams.get('srtst'), 's1');
  assert.equal(url.searchParams.get('ei'), 'e1');
  assert.equal(url.searchParams.get('q'), 'Сколько будет 2+2?');
  assert.equal(url.searchParams.get('elrc'), 'l1');
  assert.equal(url.searchParams.get('yv'), '3');
  assert.equal(url.searchParams.get('hl'), 'ru');
  assert.equal(url.searchParams.get('udm'), '50');
  assert.equal(url.searchParams.get('async'), '_fmt:adl,_xsrf:x1');
  assert.equal(url.searchParams.get('mstk'), null);
  assert.equal(url.searchParams.get('cs'), null);
  assert.equal(url.searchParams.get('csuir'), null);
  assert.equal(url.searchParams.get('category'), null);
});

test('buildFolifUrl: follow-up adds mstk, cs=0 and csuir=0', () => {
  const url = buildFolifUrl({
    prompt: 'Умножь предыдущий ответ на три',
    lang: 'en',
    tokens: { srtst: 's2', ei: 'e2', elrc: 'l2', folifXsrf: 'x2' },
    mstk: 'MSTK_LAST_VALUE'
  });

  assert.equal(url.searchParams.get('mstk'), 'MSTK_LAST_VALUE');
  assert.equal(url.searchParams.get('cs'), '0');
  assert.equal(url.searchParams.get('csuir'), '0');
  assert.equal(url.searchParams.get('elrc'), 'l2');
  assert.equal(url.searchParams.get('hl'), 'en');
  assert.equal(url.searchParams.get('async'), '_fmt:adl,_xsrf:x2');
});

test('buildFolifUrl: encodes prompts with query delimiters', () => {
  const prompt = 'Что & почему? #1 = 100%';
  const url = buildFolifUrl({
    prompt,
    tokens: { srtst: 's', ei: 'e', elrc: 'l', folifXsrf: 'x' }
  });

  assert.equal(url.searchParams.get('q'), prompt);
  assert.equal(url.searchParams.get('srtst'), 's');
});

test('buildFolifUrl: rejects empty prompt and names missing tokens only', () => {
  assert.throws(() => buildFolifUrl({ prompt: '  ', tokens: {} }), /Prompt is empty/);

  assert.throws(
    () => buildFolifUrl({ prompt: 'hello', tokens: { srtst: S.srtst } }),
    (error) => {
      assert.match(error.message, /Missing folif tokens: ei, elrc, folifXsrf/);
      assert.ok(!error.message.includes(S.srtst));
      return true;
    }
  );
});

// --- Token extraction -------------------------------------------------------

test('extractFolifTokens: picks data-elrc and data-xsrf-folif-token only', () => {
  const tokens = extractFolifTokens(shellHtml());
  assert.deepEqual(tokens, { elrc: S.elrc, folifXsrf: S.folifXsrf });
});

test('extractFolifTokens: returns nulls when attributes are absent or empty', () => {
  assert.deepEqual(extractFolifTokens(shellHtml({ withFolifTokens: false })), {
    elrc: null,
    folifXsrf: null
  });
  assert.deepEqual(extractFolifTokens(''), { elrc: null, folifXsrf: null });
});

test('extractMstk: takes the last data-mstk value', () => {
  assert.equal(extractMstk(answerHtml('Ответ.', ['m1', 'm2', 'm3'])), 'm3');
  assert.equal(extractMstk(answerHtml('Ответ.', ['only'])), 'only');
});

test('extractMstk: ignores lookalike attributes and returns null when absent', () => {
  assert.equal(extractMstk(answerHtml('Ответ.')), null);
  assert.equal(extractMstk('<div data-mstk-extra="nope" data-mstkfoo="nope2"></div>'), null);
});

// --- openSession ------------------------------------------------------------

test('openSession: loads the shell, answers the first turn, keeps a reusable session', async () => {
  const fetcher = sequenceFetcher([
    { body: shellHtml() },
    { body: answerHtml('Четыре.', ['m1', 'm2', 'm3']) }
  ]);

  const session = await openSession('Сколько будет 2+2?', { cookies: jar(), fetcher });

  assert.equal(session.answer, 'Четыре.');
  assert.equal(session.turn, 1);
  assert.equal(session.mstk, 'm3');
  assert.equal(session.srtst, S.srtst);
  assert.equal(session.ei, S.ei);
  assert.equal(session.elrc, S.elrc);
  assert.equal(session.folifXsrf, S.folifXsrf);
  assert.equal(session.lang, 'ru');
  assert.ok(session.cookieJar instanceof CookieJar);

  assert.equal(fetcher.calls.length, 2);
  const pageUrl = new URL(fetcher.calls[0].url);
  assert.equal(pageUrl.pathname, '/search');
  assert.equal(pageUrl.searchParams.get('q'), 'Сколько будет 2+2?');
  assert.equal(pageUrl.searchParams.get('udm'), '50');
  assert.equal(pageUrl.searchParams.get('hl'), 'ru');

  const folifUrl = new URL(fetcher.calls[1].url);
  assert.equal(folifUrl.pathname, '/async/folif');
  assert.equal(folifUrl.searchParams.get('q'), 'Сколько будет 2+2?');
  assert.equal(folifUrl.searchParams.get('elrc'), S.elrc);
  assert.equal(folifUrl.searchParams.get('async'), `_fmt:adl,_xsrf:${S.folifXsrf}`);
  assert.equal(folifUrl.searchParams.get('mstk'), null);

  assert.equal(fetcher.calls[1].options.jar, session.cookieJar);
  assert.equal(fetcher.calls[1].options.headers.referer, 'https://www.google.com/');
  assert.equal(fetcher.calls[1].options.headers['x-sg-e'], '2,isrpe=1,hcs=1');
});

test('openSession: missing elrc/folif tokens raise GoogleRefusedError without leaking', async () => {
  const fetcher = sequenceFetcher([{ body: shellHtml({ withFolifTokens: false }) }]);

  await assert.rejects(
    () => openSession('hello', { cookies: jar(), fetcher }),
    (error) => {
      assert.ok(error instanceof GoogleRefusedError);
      assert.equal(error.details.stage, 'page');
      assert.deepEqual(error.details.missing, ['elrc', 'folifXsrf']);
      assert.deepEqual(error.details.cookieNames, ['AEC']);
      return assertNoLeak(error);
    }
  );
  assert.equal(fetcher.calls.length, 1);
});

test('openSession: a 200 without an answer raises GoogleRefusedError at folif stage', async () => {
  const fetcher = sequenceFetcher([
    { body: shellHtml() },
    { body: '<html><body>no answer here</body></html>' }
  ]);

  await assert.rejects(
    () => openSession('hello', { cookies: jar(), fetcher }),
    (error) => {
      assert.ok(error instanceof GoogleRefusedError);
      assert.equal(error.details.stage, 'folif');
      assert.equal(error.details.status, 200);
      return assertNoLeak(error);
    }
  );
});

// --- followUp ---------------------------------------------------------------

test('followUp: sends mstk, returns the answer and increments the turn', async () => {
  const fetcher = sequenceFetcher([
    { body: shellHtml() },
    { body: answerHtml('Четыре.', ['m1', 'm2', 'm3']) },
    { body: answerHtml('Двенадцать.', ['n1', 'n2']) }
  ]);
  const session = await openSession('Сколько будет 2+2?', { cookies: jar(), fetcher });

  const result = await followUp(session, 'Умножь предыдущий ответ на три', { fetcher });

  assert.equal(result.answer, 'Двенадцать.');
  assert.equal(result.session, session);
  assert.equal(session.turn, 2);
  assert.equal(session.mstk, 'n2');
  assert.equal(session.elrc, S.elrc);

  const followUrl = new URL(fetcher.calls[2].url);
  assert.equal(followUrl.pathname, '/async/folif');
  assert.equal(followUrl.searchParams.get('mstk'), 'm3');
  assert.equal(followUrl.searchParams.get('cs'), '0');
  assert.equal(followUrl.searchParams.get('csuir'), '0');
  assert.equal(followUrl.searchParams.get('q'), 'Умножь предыдущий ответ на три');
  assert.equal(fetcher.calls[2].options.jar, session.cookieJar);
});

test('followUp: HTTP 400 raises SessionExpiredError and leaves the session unchanged', async () => {
  const session = {
    answer: 'Четыре.',
    srtst: S.srtst,
    ei: S.ei,
    elrc: S.elrc,
    folifXsrf: S.folifXsrf,
    mstk: 'MSTK_OLD_VALUE',
    lang: 'ru',
    cookieJar: jar(),
    turn: 3
  };
  const fetcher = sequenceFetcher([{ status: 400, body: 'Error 400 (Bad Request)!!1' }]);

  await assert.rejects(
    () => followUp(session, 'next', { fetcher }),
    (error) => {
      assert.ok(error instanceof SessionExpiredError);
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'SessionExpiredError');
      assert.equal(error.code, 'session-expired');
      assert.equal(error.details.status, 400);
      assert.equal(error.details.stage, 'folif');
      return assertNoLeak(error);
    }
  );

  assert.equal(session.turn, 3);
  assert.equal(session.mstk, 'MSTK_OLD_VALUE');
});

test('followUp: 429 raises a bot-check refusal without leaking', async () => {
  const session = {
    srtst: S.srtst,
    ei: S.ei,
    elrc: S.elrc,
    folifXsrf: S.folifXsrf,
    mstk: 'MSTK_OLD_VALUE',
    lang: 'ru',
    cookieJar: jar(),
    turn: 1
  };
  const fetcher = sequenceFetcher([{ status: 429, body: 'too many requests' }]);

  await assert.rejects(
    () => followUp(session, 'next', { fetcher }),
    (error) => {
      assert.ok(error instanceof GoogleRefusedError);
      assert.equal(error.details.stage, 'bot-check');
      assert.equal(error.details.status, 429);
      return assertNoLeak(error);
    }
  );
});

test('followUp: a /sorry redirect is treated as a bot check', async () => {
  const session = {
    srtst: S.srtst,
    ei: S.ei,
    elrc: S.elrc,
    folifXsrf: S.folifXsrf,
    mstk: 'MSTK_OLD_VALUE',
    lang: 'ru',
    cookieJar: jar(),
    turn: 1
  };
  const fetcher = sequenceFetcher([
    { status: 200, body: '<html><title>unusual traffic</title></html>', finalUrl: 'https://www.google.com/sorry/index?continue=x' }
  ]);

  await assert.rejects(
    () => followUp(session, 'next', { fetcher }),
    (error) => {
      assert.equal(error.details.stage, 'bot-check');
      return assertNoLeak(error);
    }
  );
});

test('followUp: a 200 without an answer does not advance the turn', async () => {
  const session = {
    srtst: S.srtst,
    ei: S.ei,
    elrc: S.elrc,
    folifXsrf: S.folifXsrf,
    mstk: 'MSTK_OLD_VALUE',
    lang: 'ru',
    cookieJar: jar(),
    turn: 1
  };
  const fetcher = sequenceFetcher([{ body: '<html><body>no answer</body></html>' }]);

  await assert.rejects(
    () => followUp(session, 'next', { fetcher }),
    (error) => {
      assert.ok(error instanceof GoogleRefusedError);
      assert.equal(error.details.stage, 'folif');
      return assertNoLeak(error);
    }
  );

  assert.equal(session.turn, 1);
  assert.equal(session.mstk, 'MSTK_OLD_VALUE');
});

test('followUp: rejects a session without mstk or cookie jar', async () => {
  const fetcher = sequenceFetcher([]);
  await assert.rejects(() => followUp(null, 'next', { fetcher }), /Session is required/);
  await assert.rejects(
    () => followUp({ cookieJar: jar() }, 'next', { fetcher }),
    /conversation token/
  );
  await assert.rejects(
    () => followUp({ mstk: 'm', turn: 1 }, 'next', { fetcher }),
    /cookie jar/
  );
  await assert.rejects(() => followUp({ mstk: 'm', cookieJar: jar() }, '  ', { fetcher }), /Prompt is empty/);
});
