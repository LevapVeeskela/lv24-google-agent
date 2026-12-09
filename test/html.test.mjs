import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswer, parseTokens } from '../src/html.mjs';
import { buildFolwrUrl } from '../src/google.mjs';
import { extractJson } from '../src/agent.mjs';
import { executeTool } from '../src/tools.mjs';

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
