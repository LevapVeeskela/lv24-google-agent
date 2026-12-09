import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAnswer, parseTokens, hasAnswer, missingFolwrTokens } from '../src/html.mjs';
import { buildFolwrUrl } from '../src/google.mjs';
import { extractJson } from '../src/agent.mjs';
import { executeTool } from '../src/tools.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

test('parseAnswer extracts a simple aimfl answer', () => {
  const html = '<div><span data-subtree="aimfl">Париж</span><span>поделиться</span></div>';
  assert.equal(parseAnswer(html), 'Париж');
});

test('parseAnswer joins top-level aimfl chunks', () => {
  const html = `
    <div><span data-subtree="aimfl">Первая часть.</span></div>
    <div><span data-subtree="aimfl">Вторая часть.</span></div>`;
  assert.equal(parseAnswer(html), 'Первая часть.\n\nВторая часть.');
});

test('parseAnswer does not duplicate nested aimfl nodes', () => {
  const html = '<div data-subtree="aimfl">Внешний <span data-subtree="aimfl">вложенный</span></div>';
  assert.equal(parseAnswer(html), 'Внешний вложенный');
});

test('parseAnswer falls back to body text and cuts AI boilerplate', () => {
  const html = '<html><body><div>Ответ без aimfl.</div><div>В ответах искусственного интеллекта могут быть ошибки.</div></body></html>';
  assert.equal(parseAnswer(html), 'Ответ без aimfl.');
});

test('parseAnswer decodes entities and normalizes spacing (fixture)', () => {
  assert.equal(parseAnswer(fixture('simple.html')), '«Париж» — столица Франции.');
});

test('parseAnswer keeps headings, paragraphs, lists and inline formatting (fixture)', () => {
  const expected = [
    '## Ключевые факты',
    '',
    'Париж — **столица** Франции и *крупнейший* город страны.',
    '',
    'Город расположен на реке Сена.',
    '',
    '- Население — около 2,1 млн человек.',
    '- Площадь — 105 км².',
    '  - Включая парки.',
    '',
    '2. Эйфелева башня',
    '3. Лувр'
  ].join('\n');
  assert.equal(parseAnswer(fixture('paragraphs-list.html')), expected);
});

test('parseAnswer renders links, inline code and code blocks (fixture)', () => {
  const expected = [
    'Подробнее см. [официальный сайт](https://example.com/paris) и [страницу фактов](https://example.com/facts?a=1&b=2).',
    '',
    'Запустите `npm test`, чтобы проверить сборку.',
    '',
    '```js',
    "const city = 'Paris';",
    'if (city.length < 10) {',
    '  console.log(`<b>${city}</b>`);',
    '}',
    '```'
  ].join('\n');
  assert.equal(parseAnswer(fixture('link-code.html')), expected);
});

test('parseAnswer joins multiple top-level aimfl chunks (fixture)', () => {
  assert.equal(
    parseAnswer(fixture('multiple-chunks.html')),
    'Первая часть ответа.\n\nВторая часть ответа.'
  );
});

test('parseAnswer renders nested aimfl chunks once (fixture)', () => {
  const answer = parseAnswer(fixture('nested-aimfl.html'));
  assert.equal(answer, 'Внешний абзац.\n\nВложенный абзац.\n\nГлубже.');
  assert.equal(answer.match(/Вложенный абзац\./g).length, 1);
  assert.equal(answer.match(/Глубже\./g).length, 1);
});

test('parseAnswer strips UI buttons, labels and file counts (fixture)', () => {
  const answer = parseAnswer(fixture('ui-buttons.html'));
  assert.equal(answer, 'Полезный ответ с [источником](https://example.com/src).');
  for (const ui of [
    'Показать все',
    'Свернуть',
    'Скопировать',
    'Поделиться',
    'Хороший ответ',
    'Плохой ответ',
    'Об этом ответе',
    '3 источника'
  ]) {
    assert.equal(answer.includes(ui), false, `unexpected UI text: ${ui}`);
  }
});

test('parseAnswer body fallback drops page chrome and boilerplate (fixture)', () => {
  const answer = parseAnswer(fixture('fallback.html'));
  assert.equal(answer, '# Ответ\n\nТекст без aimfl, но с **разметкой**.');
  assert.equal(answer.includes('Главная'), false);
  assert.equal(answer.includes('Поделиться'), false);
  assert.equal(answer.includes('В ответах искусственного интеллекта'), false);
});

test('hasAnswer ignores an aimfl marker inside script text (fixture)', () => {
  assert.equal(hasAnswer(fixture('no-answer-script.html')), false);
});

test('hasAnswer accepts a real aimfl node with text (fixture)', () => {
  assert.equal(hasAnswer(fixture('simple.html')), true);
});

test('hasAnswer rejects empty or whitespace-only aimfl nodes (fixture)', () => {
  assert.equal(hasAnswer(fixture('empty-aimfl.html')), false);
  assert.equal(hasAnswer('<div data-subtree="aimfl"> </div>'), false);
  assert.equal(hasAnswer('<div data-subtree="aimfl">4</div>'), true);
});

test('parseAnswer preserves math results from MathML, SVG, img alt and aria-label (fixture)', () => {
  const expected = [
    '2 + 2 = 4',
    '',
    '4 × 3 = 12',
    '',
    '5 + 5 = 10',
    '',
    '6 + 6 = 12',
    '',
    '7 + 7 = 14',
    '',
    '8 + 8 = 16'
  ].join('\n');
  const answer = parseAnswer(fixture('math-answer.html'));
  assert.equal(answer, expected);
  assert.equal(answer.includes('Поделиться'), false);
  assert.equal(answer.includes('Скопировать'), false);
  assert.equal(/^×$/m.test(answer), false);
});

test('parseAnswer prefers the full aimc container over the aimfl highlight (fixture)', () => {
  const expected = [
    'Фотосинтез — это процесс, при котором растения превращают свет в питательные вещества. Продолжение ответа.',
    '',
    'Второй абзац с **важным** выводом.'
  ].join('\n');
  const answer = parseAnswer(fixture('aimc-answer.html'));
  assert.equal(answer, expected);
  assert.equal(answer.includes('Фоксфорд'), false);
  assert.equal(answer.includes('Хотите узнать'), false);
  assert.equal(answer.includes('В ответах искусственного интеллекта'), false);
});

test('parseAnswer keeps math from the aimc continuation, not just the aimfl prefix (fixture)', () => {
  const answer = parseAnswer(fixture('aimc-math.html'));
  assert.equal(answer, '2 + 2 будет 4.\n\n4 × 3 будет 12.');
  assert.equal(answer.includes('2 + 2 будет 4'), true);
  assert.equal(answer.includes('4 × 3 будет 12'), true);
});

test('parseAnswer cuts aimc suggestions, source chips and boilerplate (fixture)', () => {
  const answer = parseAnswer(fixture('aimc-boundaries.html'));
  assert.equal(answer, 'Первый абзац ответа.\n\nВторой абзац.');
  assert.equal(answer.includes('Пример'), false);
  assert.equal(answer.includes('Хотите узнать больше'), false);
  assert.equal(answer.includes('ошибки'), false);
});

test('parseAnswer recovers a flat streamed answer from document text (fixture)', () => {
  const expected =
    'Фотосинтез — это процесс, при котором растения превращают свет в питательные вещества. Для этого они поглощают воду и углекислый газ. В результате выделяется кислород, необходимый для дыхания.';
  const answer = parseAnswer(fixture('flat-aimc-shell.html'));
  assert.equal(answer, expected);
  assert.equal(answer.length > 'Фотосинтез'.length, true);
  assert.equal(answer.includes('процесс, при котором'), true);
  assert.equal(answer.includes('Для этого'), true);
  assert.equal(answer.includes('кислород'), true);
  assert.equal(answer.includes('Общее 0 файлов'), false);
  assert.equal(answer.includes('Чтобы рассказать'), false);
  assert.equal(answer.includes('В ответах искусственного интеллекта'), false);
  assert.equal(answer.includes('Пример'), false);
  assert.equal(hasAnswer(fixture('flat-aimc-shell.html')), true);
});

test('parseAnswer strips a same-line trailing source chip (fixture)', () => {
  const expected =
    'Фотосинтез — это процесс, при котором растения создают питательные вещества. В результате они создают основу для всей жизни на планете.';
  const answer = parseAnswer(fixture('flat-source-chip.html'));
  assert.equal(answer, expected);
  assert.equal(answer.endsWith('на планете.'), true);
  assert.equal(answer.includes('Фоксфорд'), false);
  assert.equal(answer.includes('+2'), false);
});

test('parseAnswer strips trailing source links but keeps inline links (fixture)', () => {
  const answer = parseAnswer(fixture('flat-source-link.html'));
  assert.equal(
    answer,
    'Фотосинтез — это процесс, при котором растения создают питательные вещества. Подробнее: [docs](https://example.com).\n\nВ результате выделение кислорода.'
  );
  assert.equal(answer.includes('[docs](https://example.com)'), true);
  assert.equal(answer.includes('Фоксфорд'), false);
  assert.equal(answer.includes('goto?url='), false);

  const inlineOnly = parseAnswer(
    '<div data-subtree="aimc"><h3>Ответ в режиме ИИ, исходный запрос: "x"</h3><p>Короткий ответ. <a href="https://example.com">docs</a></p></div>'
  );
  assert.equal(inlineOnly, 'Короткий ответ. [docs](https://example.com)');
});

test('parseAnswer strips trailing concatenated UI labels only (fixture)', () => {
  const answer = parseAnswer(fixture('flat-ui-labels.html'));
  assert.equal(
    answer,
    'Нажмите «Показать все», чтобы увидеть список. Это поможет разобраться с математической задачей? Напишите условие, и я помогу решить.'
  );
  assert.equal(answer.includes('«Показать все»'), true);
  assert.equal(answer.endsWith('Показать всеСвернуть'), false);
  assert.equal(answer.endsWith('решить.'), true);
});

test('parseAnswer keeps legitimate numeric-plus and label sentences', () => {
  const numeric = parseAnswer(
    '<div data-subtree="aimc"><h3>Ответ в режиме ИИ, исходный запрос: "x"</h3><p>Пример. 5 + 2</p></div>'
  );
  assert.equal(numeric, 'Пример. 5 + 2');

  const sentence = parseAnswer(
    '<div data-subtree="aimc"><h3>Ответ в режиме ИИ, исходный запрос: "x"</h3><p>Я хочу показать все</p></div>'
  );
  assert.equal(sentence, 'Я хочу показать все');
});

test('parseAnswer strips a trailing www.google.com/url source link', () => {
  const answer = parseAnswer(
    '<div data-subtree="aimc"><h3>Ответ в режиме ИИ, исходный запрос: "x"</h3><p>Короткий ответ. <a href="https://www.google.com/url?q=https://example.com">Источник</a></p></div>'
  );
  assert.equal(answer, 'Короткий ответ.');
});

test('parseAnswer falls back to aimfl when aimc contains only chrome', () => {
  const html = `
    <div data-subtree="aimc">
      <h3>Ответ в режиме ИИ, исходный запрос: "x"</h3>
      <div>В ответах искусственного интеллекта могут быть ошибки.</div>
    </div>
    <div><span data-subtree="aimfl">Короткий ответ.</span></div>`;
  assert.equal(parseAnswer(html), 'Короткий ответ.');
});

test('hasAnswer accepts aimc answers and rejects aimc chrome', () => {
  assert.equal(hasAnswer(fixture('aimc-answer.html')), true);
  assert.equal(
    hasAnswer(
      '<div data-subtree="aimc"><h3>Ответ в режиме ИИ, исходный запрос: "x"</h3><div>В ответах искусственного интеллекта могут быть ошибки.</div></div>'
    ),
    false
  );
  assert.equal(
    parseAnswer(
      '<div data-subtree="aimc"><h3>AI Mode response, original query: "x"</h3><p>Full answer.</p></div>'
    ),
    'Full answer.'
  );
});

test('parseTokens reads folwr tokens', () => {
  const html = `
    <div data-srtst="SRT" data-garc="GARC" data-ei="EI"
         data-lro-token="MLRO" data-lro-signature="MLROS"
         data-xsrf-folwr-token="XSRF"></div>`;
  assert.deepEqual(parseTokens(html), {
    srtst: 'SRT',
    garc: 'GARC',
    ei: 'EI',
    mlro: 'MLRO',
    mlros: 'MLROS',
    xsrf: 'XSRF'
  });
});

test('parseTokens accepts single quotes and decodes entities', () => {
  const html = `<div data-srtst='S&amp;1' data-garc='G&#39;2' data-ei="E&quot;3"
    data-lro-token='&#65;&#66;' data-lro-signature='&#x43;&#x44;'
    data-xsrf-folwr-token='X&#38;Y'></div>`;
  assert.deepEqual(parseTokens(html), {
    srtst: 'S&1',
    garc: "G'2",
    ei: 'E"3',
    mlro: 'AB',
    mlros: 'CD',
    xsrf: 'X&Y'
  });
});

test('parseTokens ignores token-like script text and returns nulls when absent', () => {
  const html = `<script>var marker = 'data-srtst="FAKE"';</script><div>no tokens</div>`;
  assert.deepEqual(parseTokens(html), {
    srtst: null,
    garc: null,
    ei: null,
    mlro: null,
    mlros: null,
    xsrf: null
  });
});

test('missingFolwrTokens lists missing or blank required tokens', () => {
  assert.deepEqual(missingFolwrTokens({}), [
    'srtst',
    'garc',
    'ei',
    'mlro',
    'mlros',
    'xsrf'
  ]);
  assert.deepEqual(
    missingFolwrTokens({ srtst: 'S', garc: 'G', ei: 'E', mlro: 'M', mlros: 'MS', xsrf: 'X' }),
    []
  );
  assert.deepEqual(missingFolwrTokens({ srtst: 'S', garc: ' ', ei: 'E' }), [
    'garc',
    'mlro',
    'mlros',
    'xsrf'
  ]);
  assert.deepEqual(missingFolwrTokens({ srtst: 'S' }, ['srtst', 'garc']), ['garc']);
});

test('buildFolwrUrl contains q, tokens and async xsrf', () => {
  const url = buildFolwrUrl({
    prompt: 'столица Франции',
    tokens: { srtst: 'S', garc: 'G', ei: 'E', mlro: 'M', mlros: 'MS', xsrf: 'X' }
  });
  assert.match(url.pathname, /\/async\/folwr$/);
  assert.equal(url.searchParams.get('q'), 'столица Франции');
  assert.equal(url.searchParams.get('srtst'), 'S');
  assert.equal(url.searchParams.get('async'), '_fmt:adl,_xsrf:X');
});

test('extractJson handles plain JSON and fenced JSON', () => {
  assert.deepEqual(extractJson('{"tool":"shell","args":{"command":"Get-Date"}}'), {
    tool: 'shell',
    args: { command: 'Get-Date' }
  });
  assert.deepEqual(extractJson('```json\n{"final":"готово"}\n```'), { final: 'готово' });
  assert.deepEqual(extractJson('Пояснение {"final":"ок"} хвост'), { final: 'ок' });
  assert.equal(extractJson('нет json'), null);
});

test('executeTool refuses side effects without --yes', async () => {
  const result = await executeTool({ tool: 'shell', args: { command: 'Get-Date' } }, { yes: false });
  assert.equal(result.error, 'Confirmation required');
});

test('executeTool rejects unknown tools', async () => {
  const result = await executeTool({ tool: 'nope', args: {} }, { yes: true });
  assert.match(result.error, /Unknown tool/);
});
