import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_PORT,
  GEMINI_APP_URL,
  MODEL_ALIASES,
  MODEL_DISPLAY,
  STABLE_ANSWER_MS,
  GeminiDomError,
  GeminiError,
  GeminiLoginRequiredError,
  GeminiModelUnavailableError,
  GeminiReasoningUnavailableError,
  GeminiTimeoutError,
  answerSnapshotExpression,
  askGemini,
  buildGeminiUrl,
  cleanAnswerText,
  composerSnapshotExpression,
  extractAnswerFromHtml,
  extractReasoningState,
  findReasoningLabel,
  geminiPageStateExpression,
  isAnswerComplete,
  listModels,
  menuSnapshotExpression,
  menuSnapshotFromHtml,
  modelItemFromText,
  modelKeyFromText,
  modelsFromMenuSnapshot,
  normalizeModel,
  openGemini,
  redactGeminiUrl,
  selectModel,
  setReasoning,
  updateAnswerStability,
  userQuerySnapshotExpression
} from '../src/gemini.mjs';

const MENU_HTML = `
  <button data-test-id="bard-mode-menu-button"
          aria-label="Выбор режима, сейчас используется Авто"><span>Авто</span></button>

  <gem-menu-item role="menuitemradio" aria-checked="true" aria-disabled="false"
                 data-mode-id="cf41b0e0dd7d53e5"
                 data-test-id="bard-mode-option-cf41b0e0dd7d53e5">
    <gem-menu-item-content>
      <span>Авто</span>
      <span>Адаптируется к вашим потребностям</span>
    </gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="true"
                 data-mode-id="" data-test-id="bard-mode-option-">
    <gem-menu-item-content>
      <span>Быстрые ответы</span>
      <span>3.5 Flash-Lite</span>
      <mat-icon data-mat-icon-name="lock"></mat-icon>
    </gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="true"
                 data-mode-id="" data-test-id="bard-mode-option-">
    <gem-menu-item-content>
      <span>Повседневные дела</span>
      <span>4 Hydrogen</span>
      <mat-icon data-mat-icon-name="lock"></mat-icon>
    </gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="true"
                 data-mode-id="" data-test-id="bard-mode-option-">
    <gem-menu-item-content>
      <span>Глубокий анализ</span>
      <span>4 Neon</span>
      <span>Новинка</span>
    </gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="true"
                 data-mode-id="" data-test-id="bard-mode-option-">
    <gem-menu-item-content>
      <span>Код и сложные задачи</span>
      <span>4 Carbon</span>
      <mat-icon data-mat-icon-name="lock"></mat-icon>
    </gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitem" data-test-id="mode-picker-sign-in-button">
    <span>Войти</span>
    <span>Для расширенного доступа</span>
  </gem-menu-item>

  <gem-menu-item role="menuitemcheckbox">
    <span>Расширенные способности к размышлениям</span>
    <button role="switch" aria-checked="false" aria-disabled="false"
            class="mat-mdc-slide-toggle"></button>
  </gem-menu-item>
`;

const SIGNED_IN_MENU_HTML = `
  <button data-test-id="bard-mode-menu-button"
          aria-label="Выбор режима, сейчас используется Глубокий анализ"><span>4 Neon</span></button>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="mode-auto" data-test-id="bard-mode-option-mode-auto">
    <gem-menu-item-content><span>Авто</span><span>Адаптируется к вашим потребностям</span></gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="mode-flash" data-test-id="bard-mode-option-mode-flash">
    <gem-menu-item-content><span>Быстрые ответы</span><span>3.5 Flash-Lite</span></gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="mode-hydrogen" data-test-id="bard-mode-option-mode-hydrogen">
    <gem-menu-item-content><span>Повседневные дела</span><span>4 Hydrogen</span></gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="true" aria-disabled="false"
                 data-mode-id="mode-neon" data-test-id="bard-mode-option-mode-neon">
    <gem-menu-item-content><span>Глубокий анализ</span><span>4 Neon</span></gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="mode-carbon" data-test-id="bard-mode-option-mode-carbon">
    <gem-menu-item-content><span>Код и сложные задачи</span><span>4 Carbon</span></gem-menu-item-content>
  </gem-menu-item>

  <gem-menu-item role="menuitemcheckbox">
    <span>Расширенные способности к размышлениям</span>
    <button role="switch" aria-checked="true" aria-disabled="false"
            class="mat-mdc-slide-toggle-checked"></button>
  </gem-menu-item>
`;

test('model aliases cover the five canonical models', () => {
  assert.deepEqual(Object.keys(MODEL_ALIASES), ['auto', 'flash', 'hydrogen', 'neon', 'carbon']);
  for (const [key, aliases] of Object.entries(MODEL_ALIASES)) {
    assert.ok(aliases.length >= 3, `${key} should have aliases`);
    assert.equal(normalizeModel(MODEL_DISPLAY[key]), key);
    for (const alias of aliases) {
      assert.equal(normalizeModel(alias), key, `alias ${alias} -> ${key}`);
    }
  }
});

test('normalizeModel is case/space tolerant and rejects unknowns', () => {
  assert.equal(normalizeModel('  NEON '), 'neon');
  assert.equal(normalizeModel('4   Hydrogen'), 'hydrogen');
  assert.equal(normalizeModel('3.5  Flash  Lite'), 'flash');
  assert.equal(normalizeModel('FlashLite'), 'flash');
  assert.equal(normalizeModel('Быстрые ответы'), 'flash');
  assert.equal(normalizeModel('Глубокий анализ'), 'neon');
  assert.equal(normalizeModel('gemini 4 carbon'), 'carbon');
  for (const value of ['', '   ', null, undefined, 'gpt-5', 'ultra', 'reasoning-only', 'flashlight', 'autopilot']) {
    assert.equal(normalizeModel(value), null, `unknown ${String(value)}`);
  }
});

test('modelKeyFromText reads the model button aria-label', () => {
  assert.equal(modelKeyFromText('Выбор режима, сейчас используется Авто'), 'auto');
  assert.equal(modelKeyFromText('Выбор режима, сейчас используется 4 Neon'), 'neon');
  assert.equal(modelKeyFromText('Выбор режима, сейчас используется Глубокий анализ'), 'neon');
  assert.equal(modelKeyFromText('Выбор режима, сейчас используется Код и сложные задачи'), 'carbon');
  assert.equal(modelKeyFromText('Выбор режима'), null);
});

test('modelItemFromText parses the observed anonymous menu rows', () => {
  assert.deepEqual(modelItemFromText('Авто Адаптируется к вашим потребностям'), {
    label: 'Авто',
    model: 'Auto',
    description: 'Адаптируется к вашим потребностям',
    key: 'auto'
  });
  assert.deepEqual(modelItemFromText('Повседневные дела 4 Hydrogen'), {
    label: 'Повседневные дела',
    model: '4 Hydrogen',
    description: '',
    key: 'hydrogen'
  });
  assert.deepEqual(modelItemFromText('Глубокий анализ 4 Neon Новинка'), {
    label: 'Глубокий анализ',
    model: '4 Neon',
    description: '',
    key: 'neon'
  });
  assert.deepEqual(modelItemFromText('Код и сложные задачи 4 Carbon'), {
    label: 'Код и сложные задачи',
    model: '4 Carbon',
    description: '',
    key: 'carbon'
  });
  assert.deepEqual(modelItemFromText('Быстрые ответы 3.5 Flash-Lite'), {
    label: 'Быстрые ответы',
    model: '3.5 Flash-Lite',
    description: '',
    key: 'flash'
  });
});

test('modelItemFromText handles label-only rows and unknown sign-in rows', () => {
  assert.equal(modelItemFromText('Глубокий анализ').key, 'neon');
  assert.equal(modelItemFromText('Авто').key, 'auto');
  const signIn = modelItemFromText('Войти Для расширенного доступа');
  assert.equal(signIn.key, null);
  assert.equal(signIn.model, null);
  assert.equal(signIn.label, 'Войти Для расширенного доступа');
});

test('buildGeminiUrl builds the app URL and encodes the language', () => {
  assert.equal(GEMINI_APP_URL, 'https://gemini.google.com/app');
  assert.equal(buildGeminiUrl(), 'https://gemini.google.com/app?hl=ru');
  assert.equal(buildGeminiUrl('en'), 'https://gemini.google.com/app?hl=en');
  assert.equal(buildGeminiUrl(''), 'https://gemini.google.com/app?hl=ru');
  assert.equal(buildGeminiUrl('pt-BR'), 'https://gemini.google.com/app?hl=pt-BR');
  assert.equal(new URL(buildGeminiUrl('ru RU')).searchParams.get('hl'), 'ru RU');
});

test('redactGeminiUrl keeps origin/path and redacts every query value', () => {
  const raw = 'https://gemini.google.com/app?hl=ru&q=SECRET_PROMPT&token=SECRET_TOKEN';
  const redacted = redactGeminiUrl(raw);
  assert.equal(
    redacted,
    'https://gemini.google.com/app?hl=<redacted>&q=<redacted>&token=<redacted>'
  );
  assert.ok(!redacted.includes('SECRET'));
});

test('menuSnapshotFromHtml parses synthetic gem-menu-item markup', () => {
  const snapshot = menuSnapshotFromHtml(MENU_HTML);
  assert.equal(snapshot.button.found, true);
  assert.equal(snapshot.button.text, 'Авто');
  assert.equal(snapshot.button.ariaLabel, 'Выбор режима, сейчас используется Авто');
  assert.equal(snapshot.items.length, 7);
  assert.equal(snapshot.items[0].role, 'menuitemradio');
  assert.equal(snapshot.items[0].ariaChecked, 'true');
  assert.equal(snapshot.items[0].modeId, 'cf41b0e0dd7d53e5');
  assert.equal(snapshot.items[1].hasLock, true);
  assert.equal(snapshot.items[1].text, 'Быстрые ответы 3.5 Flash-Lite');
  assert.equal(snapshot.items[5].testId, 'mode-picker-sign-in-button');
  assert.equal(snapshot.reasoning.found, true);
  assert.equal(snapshot.reasoning.ariaChecked, 'false');
});

test('modelsFromMenuSnapshot returns five models and hides sign-in/reasoning rows', () => {
  const models = modelsFromMenuSnapshot(menuSnapshotFromHtml(MENU_HTML));
  assert.equal(models.length, 5);
  assert.deepEqual(
    models.map((item) => item.label),
    ['Авто', 'Быстрые ответы', 'Повседневные дела', 'Глубокий анализ', 'Код и сложные задачи']
  );
  assert.deepEqual(
    models.map((item) => item.enabled),
    [true, false, false, false, false]
  );
  assert.deepEqual(
    models.map((item) => item.checked),
    [true, false, false, false, false]
  );
  assert.deepEqual(models[0], {
    label: 'Авто',
    model: 'Auto',
    description: 'Адаптируется к вашим потребностям',
    enabled: true,
    checked: true,
    modeId: 'cf41b0e0dd7d53e5'
  });
  assert.equal(models[3].description, '');
});

test('modelsFromMenuSnapshot hides a sign-in row even if its role changes', () => {
  const snapshot = menuSnapshotFromHtml(
    '<gem-menu-item role="menuitemradio">Войти Для расширенного доступа</gem-menu-item>'
  );
  assert.deepEqual(modelsFromMenuSnapshot(snapshot), []);
});

test('modelsFromMenuSnapshot reflects a signed-in menu', () => {  const models = modelsFromMenuSnapshot(menuSnapshotFromHtml(SIGNED_IN_MENU_HTML));
  assert.equal(models.length, 5);
  assert.ok(models.every((item) => item.enabled === true));
  assert.deepEqual(
    models.map((item) => item.checked),
    [false, false, false, true, false]
  );
  assert.equal(models[3].modeId, 'mode-neon');
});

test('extractReasoningState parses aria and class state without guessing', () => {
  assert.deepEqual(extractReasoningState({ found: false }), {
    present: false,
    enabled: false,
    disabled: false,
    label: ''
  });
  assert.equal(
    extractReasoningState({
      found: true,
      ariaChecked: 'true',
      text: 'Расширенные способности к размышлениям'
    }).enabled,
    true
  );
  assert.equal(extractReasoningState({ found: true, ariaChecked: 'false' }).enabled, false);
  assert.equal(
    extractReasoningState({ found: true, ariaChecked: null, className: 'mat-mdc-slide-toggle-checked' })
      .enabled,
    true
  );
  assert.equal(
    extractReasoningState({ found: true, ariaChecked: null, className: 'mdc-switch--unchecked' }).enabled,
    false
  );
  // aria-checked is authoritative over a stale class.
  const stale = extractReasoningState({
    found: true,
    ariaChecked: 'false',
    className: 'mdc-switch--checked'
  });
  assert.equal(stale.enabled, false);
  const disabled = extractReasoningState({
    found: true,
    ariaChecked: 'true',
    ariaDisabled: 'true',
    text: 'Extended thinking'
  });
  assert.deepEqual(disabled, {
    present: true,
    enabled: true,
    disabled: true,
    label: 'Extended thinking'
  });
});

test('findReasoningLabel handles RU and EN markers', () => {
  assert.equal(
    findReasoningLabel('Расширенные способности к размышлениям'),
    'Расширенные способности к размышлениям'
  );
  assert.equal(findReasoningLabel('Extended thinking'), 'Extended thinking');
  assert.equal(findReasoningLabel('just a normal row'), '');
});

test('menu snapshot reasoning row is parsed from synthetic HTML', () => {
  const state = extractReasoningState(menuSnapshotFromHtml(MENU_HTML).reasoning);
  assert.deepEqual(state, {
    present: true,
    enabled: false,
    disabled: false,
    label: 'Расширенные способности к размышлениям'
  });
  assert.equal(menuSnapshotFromHtml('<div>no switch</div>').reasoning.found, false);
});

test('page-side expressions are valid JavaScript', () => {
  const expressions = {
    page: geminiPageStateExpression(),
    menu: menuSnapshotExpression(),
    composer: composerSnapshotExpression(),
    queries: userQuerySnapshotExpression(),
    answer: answerSnapshotExpression(),
    answerHtml: answerSnapshotExpression({ includeHtml: true })
  };
  for (const [name, expression] of Object.entries(expressions)) {
    assert.doesNotThrow(() => new Function(`return ${expression}`), `${name} compiles`);
  }
  assert.ok(expressions.page.includes('accounts.google.com'));
  assert.ok(expressions.page.includes('consent.google.com'));
  assert.ok(expressions.menu.includes('gem-menu-item'));
  assert.ok(expressions.menu.includes('bard-mode-menu-button'));
  assert.ok(expressions.answer.includes('model-response'));
  assert.equal(expressions.answer.includes('outerHTML'), false);
  assert.equal(expressions.answerHtml.includes('outerHTML'), true);
});

test('extractAnswerFromHtml renders Markdown and drops UI/footer noise', () => {
  const html = `
    <model-response>
      <message-content>
        <h2>Заголовок</h2>
        <p>Текст <strong>жирный</strong> и <code>код</code>.</p>
        <ul><li>Первый</li><li>Второй</li></ul>
        <pre><code class="language-js">if (a &lt; b) {
  console.log("&lt;ok&gt;");
}</code></pre>
        <a href="https://example.com">Ссылка</a>
        <button aria-label="Скопировать">Скопировать</button>
        <div>Gemini может ошибаться.</div>
      </message-content>
    </model-response>`;
  const answer = extractAnswerFromHtml(html);
  assert.match(answer, /^## Заголовок/m);
  assert.match(answer, /Текст \*\*жирный\*\* и `код`\./);
  assert.match(answer, /^- Первый$/m);
  assert.match(answer, /^- Второй$/m);
  assert.match(answer, /```js\nif \(a < b\) \{/);
  assert.match(answer, /console\.log\("<ok>"\);/);
  assert.match(answer, /\[Ссылка\]\(https:\/\/example\.com\)/);
  assert.ok(!answer.includes('Скопировать'));
  assert.ok(!answer.includes('может ошибаться'));
});

test('extractAnswerFromHtml returns only the latest model response', () => {  const html = `
    <div>
      <user-query><div class="query-text">Мой вопрос</div></user-query>
      <model-response><message-content><p>Первый ответ</p></message-content></model-response>
      <model-response><message-content><p>Второй ответ</p></message-content></model-response>
    </div>`;
  assert.equal(extractAnswerFromHtml(html), 'Второй ответ');
  assert.ok(!extractAnswerFromHtml(html).includes('Мой вопрос'));
});

test('code-block labels are removed without cutting the rest of the answer', () => {
  const html = `
    <model-response><message-content>
      <p>До кода.</p>
      <pre><code class="language-python">print(1)</code></pre>
      <div>Use code with caution.</div>
      <p>После кода.</p>
      <div>Gemini может ошибаться.</div>
    </message-content></model-response>`;
  const answer = extractAnswerFromHtml(html);
  assert.match(answer, /До кода\./);
  assert.match(answer, /print\(1\)/);
  assert.match(answer, /После кода\./);
  assert.ok(!answer.includes('Use code with caution'));
  assert.ok(!answer.includes('может ошибаться'));
});

test('extractAnswerFromHtml handles empty and UI-only input', () => {
  assert.equal(extractAnswerFromHtml(''), '');
  assert.equal(extractAnswerFromHtml('   '), '');
  assert.equal(extractAnswerFromHtml('<div><button>Скопировать</button></div>'), '');
});

test('cleanAnswerText removes the prompt echo, footer and action labels', () => {
  const text =
    'Скажи одно слово: привет\n\nПривет\n\nСкопировать\nПоделиться\nGemini может ошибаться.';
  assert.equal(cleanAnswerText(text, { prompt: 'Скажи одно слово: привет' }), 'Привет');
  assert.equal(cleanAnswerText('Просто ответ', { prompt: 'Другой вопрос' }), 'Просто ответ');
  assert.equal(cleanAnswerText('Вопрос', { prompt: 'Вопрос' }), '');
});

test('updateAnswerStability tracks the quiet window explicitly', () => {
  let state = updateAnswerStability({}, 'Ответ', 1000);
  assert.deepEqual(state, { text: 'Ответ', since: 1000, stableMs: 0 });

  state = updateAnswerStability(state, 'Ответ', 1000 + STABLE_ANSWER_MS - 1);
  assert.equal(isAnswerComplete({ text: state.text, stableMs: state.stableMs }), false);

  state = updateAnswerStability(state, 'Ответ', 1000 + STABLE_ANSWER_MS);
  assert.equal(state.stableMs, STABLE_ANSWER_MS);
  assert.equal(isAnswerComplete({ text: state.text, stableMs: state.stableMs }), true);

  const reset = updateAnswerStability(state, 'Ответ продолжается', 5000);
  assert.equal(reset.stableMs, 0);
  assert.equal(updateAnswerStability(reset, '   ', 6000).text, null);
});

test('isAnswerComplete rejects empty, busy and short-stable answers', () => {
  assert.equal(isAnswerComplete({ text: '', stableMs: 99999 }), false);
  assert.equal(isAnswerComplete({ text: 'Ответ', stableMs: 99999, busy: true }), false);
  assert.equal(isAnswerComplete({ text: 'Ответ', stableMs: STABLE_ANSWER_MS - 1 }), false);
  assert.equal(isAnswerComplete({ text: 'Ответ', stableMs: STABLE_ANSWER_MS }), true);
});

test('typed errors carry codes and sanitized details', () => {
  const details = {
    prompt: 'PRIVATE_PROMPT',
    answer: 'PRIVATE_ANSWER',
    cookie: 'SID=secret',
    token: 'secret-token',
    title: 'PRIVATE_PROMPT - Gemini',
    url: 'https://gemini.google.com/app?q=PRIVATE_PROMPT&hl=ru',
    port: 9666
  };
  const cases = [
    [new GeminiModelUnavailableError('boom', details), 'model-unavailable'],
    [new GeminiReasoningUnavailableError('boom', details), 'reasoning-unavailable'],
    [new GeminiLoginRequiredError('boom', details), 'login-required'],
    [new GeminiTimeoutError('boom', details), 'timeout'],
    [new GeminiDomError('model-menu', 'boom', details), 'model-menu']
  ];
  for (const [error, code] of cases) {
    assert.ok(error instanceof Error);
    assert.ok(error instanceof GeminiError);
    assert.equal(error.code, code);
    assert.deepEqual(error.details, {
      url: 'https://gemini.google.com/app?q=<redacted>&hl=<redacted>',
      port: 9666
    });
    const serialized = JSON.stringify(error);
    assert.ok(!serialized.includes('PRIVATE'));
    assert.ok(!serialized.includes('secret-token'));
  }
  const generic = new GeminiDomError('boom', { port: 1 });
  assert.equal(generic.code, 'dom');
  assert.equal(generic.name, 'GeminiDomError');
});

test('openGemini validates its arguments before touching Chrome', async () => {
  await assert.rejects(openGemini({ port: 0 }), /Invalid CDP port/);
  await assert.rejects(openGemini({ port: 70000 }), /Invalid CDP port/);
  await assert.rejects(openGemini({ profileDir: '   ' }), /profileDir/);
  assert.equal(DEFAULT_GEMINI_PORT, 9666);
});

test('session operations reject a missing CDP session', async () => {
  await assert.rejects(listModels({}), /requires a CDP session/);
  await assert.rejects(selectModel({}), /requires a CDP session/);
  await assert.rejects(setReasoning({}), /requires a CDP session/);
  await assert.rejects(askGemini('привет'), /requires a CDP session/);
});

test('askGemini validates the prompt and timeout first', async () => {
  await assert.rejects(askGemini('   '), /Prompt is empty/);
  await assert.rejects(askGemini('вопрос', { cdp: { call() {} }, timeoutMs: 0 }), /Invalid timeoutMs/);
});
