import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BrowserError,
  READY_TEXT,
  STABLE_TEXT_MS,
  buildAiModeUrl,
  extractAnswer,
  isAnswerReady,
  isBotPage,
  isConsentPage,
  pageSnapshotExpression,
  updateTextStability
} from '../src/browser.mjs';
import { redactUrl } from '../src/http.mjs';

test('buildAiModeUrl builds the direct AI Mode URL', () => {
  const url = new URL(buildAiModeUrl('Что такое фотосинтез?'));
  assert.equal(`${url.origin}${url.pathname}`, 'https://www.google.com/search');
  assert.equal(url.searchParams.get('q'), 'Что такое фотосинтез?');
  assert.equal(url.searchParams.get('udm'), '50');
  assert.equal(url.searchParams.get('hl'), 'ru');
});

test('buildAiModeUrl percent-encodes the prompt', () => {
  const href = buildAiModeUrl('столица Франции');
  assert.ok(href.includes(`q=${encodeURIComponent('столица Франции')}`));
  assert.ok(!href.includes('столица'));
});

test('buildAiModeUrl respects hl and rejects empty prompts', () => {
  assert.equal(new URL(buildAiModeUrl('hello', { hl: 'en' })).searchParams.get('hl'), 'en');
  assert.throws(() => buildAiModeUrl('   '), /Prompt is empty/);
  assert.throws(() => buildAiModeUrl(''), /Prompt is empty/);
});

test('partial aimfl text alone is not ready', () => {
  assert.equal(isAnswerReady({ aimflText: 'Фотосинтез — это' }), false);
  assert.equal(isAnswerReady({ aimflText: 'Фотосинтез — это', stableMs: 0 }), false);
});

test('complete marker plus aimfl text is ready', () => {
  assert.equal(
    isAnswerReady({ aimflText: 'Фотосинтез — это процесс...', bodyHasReadyMarker: true }),
    true
  );
  // The marker without answer text is not enough.
  assert.equal(isAnswerReady({ aimflText: '   ', bodyHasReadyMarker: true }), false);
  assert.equal(isAnswerReady({ bodyHasReadyMarker: true }), false);
});

test('stable text without the marker is ready only after stability', () => {
  const aimflText = 'Фотосинтез — это процесс...';
  assert.equal(isAnswerReady({ aimflText, stableMs: 0 }), false);
  assert.equal(isAnswerReady({ aimflText, stableMs: STABLE_TEXT_MS - 1 }), false);
  assert.equal(isAnswerReady({ aimflText, stableMs: STABLE_TEXT_MS }), true);
  assert.equal(isAnswerReady({ aimflText, stableMs: STABLE_TEXT_MS + 500 }), true);
  assert.equal(isAnswerReady({ aimflText: '  ', stableMs: STABLE_TEXT_MS }), false);
});

test('stability tracker does not accept the first-chunk pause', () => {
  // Replays the live smoke: the partial chunk appeared and sat unchanged for
  // 1.5 s while the rest of the answer was still being generated.
  let stability = updateTextStability({}, 'Фотосинтез — это', 3300);
  assert.equal(stability.stableMs, 0);

  stability = updateTextStability(stability, 'Фотосинтез — это', 4800);
  assert.equal(stability.stableMs, 1500);
  assert.equal(
    isAnswerReady({ aimflText: stability.text, stableMs: stability.stableMs }),
    false
  );

  // Streaming resumes: the clock resets.
  stability = updateTextStability(stability, 'Фотосинтез — это процесс...', 7000);
  assert.equal(stability.text, 'Фотосинтез — это процесс...');
  assert.equal(stability.stableMs, 0);

  // Only a genuinely quiet page is accepted, and only after STABLE_TEXT_MS.
  stability = updateTextStability(
    stability,
    'Фотосинтез — это процесс...',
    7000 + STABLE_TEXT_MS - 1
  );
  assert.equal(
    isAnswerReady({ aimflText: stability.text, stableMs: stability.stableMs }),
    false
  );

  stability = updateTextStability(
    stability,
    'Фотосинтез — это процесс...',
    7000 + STABLE_TEXT_MS
  );
  assert.equal(
    isAnswerReady({ aimflText: stability.text, stableMs: stability.stableMs }),
    true
  );
  assert.equal(stability.since, 7000);
});

test('stability tracker resets when the aimfl text disappears', () => {
  let stability = updateTextStability({}, 'Ответ', 1000);
  stability = updateTextStability(stability, '   ', 2000);
  assert.equal(stability.text, null);
  assert.equal(stability.stableMs, 0);
});

test('bot and consent snapshots are never ready answers', () => {
  const bot = {
    url: 'https://www.google.com/sorry/index?continue=abc',
    title: 'unusual traffic',
    aimflText: '',
    bodyHasReadyMarker: false
  };
  assert.equal(isBotPage(bot), true);
  assert.equal(isAnswerReady(bot), false);

  const consent = {
    url: 'https://consent.google.com/m?continue=abc',
    title: 'Before you continue',
    aimflText: '',
    bodyHasReadyMarker: true
  };
  assert.equal(isConsentPage(consent), true);
  assert.equal(isAnswerReady(consent), false);
});

test('isBotPage detects the /sorry page and bot markers', () => {
  assert.equal(isBotPage({ url: 'https://www.google.com/sorry/index?continue=abc' }), true);
  assert.equal(isBotPage({ title: 'Sorry... Our systems have detected unusual traffic' }), true);
  assert.equal(isBotPage({ title: 'Наши системы обнаружили необычный трафик' }), true);
  assert.equal(isBotPage({ bodyHasBotText: true }), true);
  assert.equal(
    isBotPage({ url: 'https://www.google.com/search?q=x&udm=50', title: 'фотосинтез' }),
    false
  );
  // A short phrase alone is not enough: the query itself may contain those words.
  assert.equal(isBotPage({ title: 'unusual traffic' }), false);
});

test('isConsentPage detects consent.google.com and consent titles', () => {
  assert.equal(isConsentPage({ url: 'https://consent.google.com/m?continue=abc' }), true);
  assert.equal(isConsentPage({ title: 'Before you continue to Google' }), true);
  assert.equal(isConsentPage({ title: 'Прежде чем перейти в Google' }), true);
  assert.equal(isConsentPage({ url: 'https://www.google.com/search?q=x&udm=50' }), false);
  assert.equal(isConsentPage(), false);
});

test('extractAnswer prefers the parsed page over the direct aimfl text', () => {
  const html = '<html><body><div>Полный ответ.</div></body></html>';
  assert.equal(extractAnswer({ aimflText: '  Короткий ', html }), 'Полный ответ.');
  assert.equal(extractAnswer({ aimflText: '  Короткий ', html: '' }), 'Короткий');
  assert.equal(extractAnswer({ aimflText: '  Короткий ' }), 'Короткий');
});

test('extractAnswer returns the full aimc answer, not the short aimfl chunk', () => {
  const html = `
    <html><body>
      <div data-subtree="aimc">
        <p>Фотосинтез — это процесс, при котором растения превращают свет в энергию.</p>
        <p>Второе предложение с подробностями.</p>
        <p>Третье предложение с выводом.</p>
      </div>
      <span data-subtree="aimfl">Фотосинтез — это</span>
    </body></html>`;
  const answer = extractAnswer({ aimflText: 'Фотосинтез — это', html });
  assert.match(answer, /Второе предложение/);
  assert.match(answer, /Третье предложение/);
  assert.notEqual(answer, 'Фотосинтез — это');
  assert.ok(answer.length > 100);
});

test('extractAnswer falls back to parseAnswer over the page HTML', () => {
  const html = '<html><body><div><span data-subtree="aimfl">Ответ</span></div></body></html>';
  assert.equal(extractAnswer({ aimflText: '', html }), 'Ответ');
  assert.equal(extractAnswer({ aimflText: '   ', html }), 'Ответ');
  assert.equal(extractAnswer({}), '');
});

test('READY_TEXT matches the AI Mode ready phrase', () => {
  assert.equal(READY_TEXT, 'Ответ от режима ИИ готов');
});

test('pageSnapshotExpression is valid page JavaScript', () => {
  for (const includeHtml of [false, true]) {
    const expression = pageSnapshotExpression({ includeHtml });
    assert.doesNotThrow(() => new Function(expression));
    assert.ok(expression.includes(JSON.stringify(READY_TEXT.toLowerCase())));
    assert.ok(expression.includes('[data-subtree*="aimfl"]'));
    assert.ok(expression.includes('node.innerText || node.textContent'));
    assert.equal(expression.includes('outerHTML'), includeHtml);
  }
});

test('pageSnapshotExpression detects the marker and bot text in a fake DOM', () => {
  const run = ({ answers = [], bodyText = '', title = '', includeHtml = false }) => {
    const nodes = answers.map((text) => ({
      innerText: text,
      textContent: text,
      parentElement: null
    }));
    const document = {
      querySelectorAll: () => nodes,
      body: { innerText: bodyText },
      title,
      documentElement: { outerHTML: '<html><body>ok</body></html>' }
    };
    const location = { href: 'https://www.google.com/search?q=x&udm=50&hl=ru' };
    const fn = new Function('document', 'location', `return ${pageSnapshotExpression({ includeHtml })}`);
    return fn(document, location);
  };

  const ready = run({ answers: ['Полный ответ.'], bodyText: 'Ответ от режима ИИ\nготов' });
  assert.equal(ready.aimflText, 'Полный ответ.');
  assert.equal(ready.bodyHasReadyMarker, true);
  assert.equal(ready.bodyHasBotText, false);

  const bot = run({ bodyText: 'Our systems have detected unusual traffic from your computer network.' });
  assert.equal(bot.bodyHasBotText, true);
  assert.equal(bot.bodyHasReadyMarker, false);

  assert.equal(
    run({ answers: ['Ответ'], includeHtml: true }).html,
    '<html><body>ok</body></html>'
  );
  assert.equal(run({ answers: ['Ответ'], includeHtml: false }).html, undefined);
});

test('redactUrl strips AI Mode query values from result and error URLs', () => {
  const raw =
    'https://www.google.com/search?q=%D1%84%D0%BE%D1%82%D0%BE%D1%81%D0%B8%D0%BD%D1%82%D0%B5%D0%B7&udm=50&hl=ru&mstk=SECRET_MSTK&mtid=SECRET_MTID';
  const redacted = redactUrl(raw);
  const parsed = new URL(redacted);

  assert.equal(`${parsed.origin}${parsed.pathname}`, 'https://www.google.com/search');
  assert.deepEqual([...parsed.searchParams.keys()], ['q', 'udm', 'hl', 'mstk', 'mtid']);
  for (const value of parsed.searchParams.values()) {
    assert.equal(value, '<redacted>');
  }
  assert.ok(!redacted.includes('SECRET_MSTK'));
  assert.ok(!redacted.includes('SECRET_MTID'));
  assert.ok(!redacted.includes(encodeURIComponent('фотосинтез')));
});

test('BrowserError drops a raw page title and prompt from details', () => {
  const prompt = 'СЕКРЕТНЫЙ_ПРОМПТ';
  const rawUrl = `https://www.google.com/search?q=${encodeURIComponent(prompt)}&udm=50&mstk=SECRET_MSTK`;
  const error = new BrowserError('timeout', 'boom', {
    url: redactUrl(rawUrl),
    title: `${prompt} - Поиск в Google`,
    port: 9444
  });

  assert.ok(!('title' in error.details));
  assert.deepEqual(error.details, { url: redactUrl(rawUrl), port: 9444 });
  const serialized = JSON.stringify(error);
  assert.ok(!serialized.includes(prompt));
  assert.ok(!serialized.includes('SECRET_MSTK'));
});

test('BrowserError carries a code and details', () => {
  const error = new BrowserError('timeout', 'boom', { port: 9444 });
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'BrowserError');
  assert.equal(error.code, 'timeout');
  assert.equal(error.message, 'boom');
  assert.deepEqual(error.details, { port: 9444 });
});
