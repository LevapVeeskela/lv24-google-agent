import test from 'node:test';
import assert from 'node:assert/strict';
import { CdpClient } from '../src/cdp.mjs';
import {
  DEFAULT_GEMINI_GLIC,
  DEFAULT_GEMINI_PORT,
  GEMINI_APP_URL,
  MODEL_ALIASES,
  MODEL_DISPLAY,
  REASONING_LEVELS,
  REASONING_SECTION_MARKERS,
  SEND_BUTTON_SELECTORS,
  STABLE_ANSWER_MS,
  GeminiDomError,
  GeminiError,
  GeminiGlicUnavailableError,
  GeminiLoginRequiredError,
  GeminiModelUnavailableError,
  GeminiReasoningUnavailableError,
  GeminiTimeoutError,
  activateGeminiTarget,
  answerSnapshotExpression,
  askGemini,
  buildGeminiUrl,
  cleanAnswerText,
  composerReadinessExpression,
  composerSnapshotExpression,
  configureGlicTarget,
  dispatchTrustedClick,
  extractAnswerFromHtml,
  extractReasoning,
  extractReasoningLevels,
  extractReasoningState,
  findReasoningLabel,
  geminiActivationExpression,
  geminiPageStateExpression,
  isAnswerComplete,
  isComposerReady,
  isGlicUnavailableText,
  keyEventPayload,
  listGeminiMenu,
  listModels,
  listReasoning,
  menuSnapshotExpression,
  menuSnapshotFromHtml,
  modelItemFromText,
  modelKeyFromText,
  modelsFromMenuSnapshot,
  normalizeModel,
  normalizeReasoningLevel,
  openGemini,
  parseReasoningOptionText,
  pickReasoningOption,
  pickSendButton,
  redactGeminiUrl,
  selectModel,
  sendButtonCandidatesExpression,
  setReasoning,
  submitDiagnosticsExpression,
  submitViaSendControl,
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

const glicMenuHtml = (checkedLevel = 'low') => {
  const checked = (level) => (level === checkedLevel ? 'true' : 'false');
  return `
  <button data-test-id="bard-mode-menu-button"
          aria-label="Выбор режима, сейчас используется Neon"><span>Neon</span></button>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="8c46e95b1a07cecc">
    <span>Авто</span><span>Адаптируется к вашим потребностям</span>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="56fdd199312815e2">
    <span>Повседневные дела</span><span>4 Hydrogen</span>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="true" aria-disabled="false"
                 data-mode-id="e6fa609c3fa255c0">
    <span>Глубокий анализ</span><span>4 Neon</span>
  </gem-menu-item>

  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="upsell_MODE_CATEGORY_ULTRA">
    <span>Код и сложные задачи</span><span>4 Carbon</span>
    <mat-icon data-mat-icon-name="lock"></mat-icon>
  </gem-menu-item>

  <gem-menu-item role="menuitem">
    <span>Уровень рассуждений</span>
    <gem-menu-item role="menuitemradio" aria-checked="${checked('low')}" aria-disabled="false">
      <span>Низкий</span><span>Быстро и эффективно</span>
    </gem-menu-item>
    <gem-menu-item role="menuitemradio" aria-checked="${checked('medium')}" aria-disabled="false">
      <span>Средний</span><span>Умеренный</span>
    </gem-menu-item>
    <gem-menu-item role="menuitemradio" aria-checked="${checked('high')}" aria-disabled="false">
      <span>Высокий</span><span>Глубокий</span>
    </gem-menu-item>
  </gem-menu-item>
`;
};

const GLIC_MENU_HTML = glicMenuHtml('low');

const NORMAL_MENU_HTML = `
  <button data-test-id="bard-mode-menu-button"
          aria-label="Выбор режима, сейчас используется Neon"><span>Neon</span></button>
  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="8c46e95b1a07cecc">
    <span>Авто</span><span>Адаптируется к вашим потребностям</span>
  </gem-menu-item>
  <gem-menu-item role="menuitemradio" aria-checked="false" aria-disabled="false"
                 data-mode-id="56fdd199312815e2">
    <span>Повседневные дела</span><span>4 Hydrogen</span>
  </gem-menu-item>
  <gem-menu-item role="menuitemradio" aria-checked="true" aria-disabled="false"
                 data-mode-id="e6fa609c3fa255c0">
    <span>Глубокий анализ</span><span>4 Neon</span>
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
    locked: false,
    upsell: false,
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

test('Glic menu: four models, locked/upsell Carbon, no reasoning radios', () => {
  const snapshot = menuSnapshotFromHtml(GLIC_MENU_HTML);
  const models = modelsFromMenuSnapshot(snapshot);
  assert.deepEqual(
    models.map((item) => item.label),
    ['Авто', 'Повседневные дела', 'Глубокий анализ', 'Код и сложные задачи']
  );
  assert.deepEqual(
    models.map((item) => item.enabled),
    [true, true, true, false]
  );
  assert.deepEqual(
    models.map((item) => item.checked),
    [false, false, true, false]
  );
  const carbon = models[3];
  assert.equal(carbon.locked, true);
  assert.equal(carbon.upsell, true);
  assert.equal(carbon.modeId, 'upsell_MODE_CATEGORY_ULTRA');
  assert.ok(!models.some((item) => /Низкий|Средний|Высокий/.test(item.label)));
});

test('Glic reasoning levels parse labels, descriptions and checked state', () => {
  const levels = extractReasoningLevels(menuSnapshotFromHtml(GLIC_MENU_HTML));
  assert.deepEqual(levels, {
    present: true,
    level: 'low',
    options: [
      { level: 'low', label: 'Низкий', description: 'Быстро и эффективно', checked: true, enabled: true },
      { level: 'medium', label: 'Средний', description: 'Умеренный', checked: false, enabled: true },
      { level: 'high', label: 'Высокий', description: 'Глубокий', checked: false, enabled: true }
    ]
  });
  const high = extractReasoningLevels(menuSnapshotFromHtml(glicMenuHtml('high')));
  assert.equal(high.level, 'high');
  assert.equal(high.options.find((option) => option.level === 'high').checked, true);
});

test('extractReasoning prefers Glic levels and falls back to the old switch', () => {
  const levels = extractReasoning(menuSnapshotFromHtml(GLIC_MENU_HTML));
  assert.equal(levels.kind, 'levels');
  assert.equal(levels.level, 'low');

  const switchSnapshot = menuSnapshotFromHtml(MENU_HTML);
  switchSnapshot.reasoning = {
    found: true,
    ariaChecked: 'true',
    ariaDisabled: 'false',
    className: 'mat-mdc-slide-toggle-checked',
    checked: true,
    text: 'Расширенные способности к размышлениям'
  };
  const switched = extractReasoning(switchSnapshot);
  assert.equal(switched.kind, 'switch');
  assert.equal(switched.level, 'high');
  assert.deepEqual(switched.options, []);

  assert.deepEqual(extractReasoning({ items: [], reasoning: { found: false } }), {
    present: false,
    level: null,
    options: [],
    kind: null,
    enabled: false,
    disabled: false,
    label: ''
  });
});

test('reasoning level aliases and boolean mapping', () => {
  assert.deepEqual(REASONING_LEVELS, ['low', 'medium', 'high']);
  assert.ok(REASONING_SECTION_MARKERS.includes('уровень рассуждений'));
  assert.ok(REASONING_SECTION_MARKERS.includes('reasoning level'));
  assert.equal(normalizeReasoningLevel(true), 'high');
  assert.equal(normalizeReasoningLevel(false), 'low');
  assert.equal(normalizeReasoningLevel('medium'), 'medium');
  assert.equal(normalizeReasoningLevel('Высокий'), 'high');
  assert.equal(normalizeReasoningLevel('НИЗКИЙ'), 'low');
  assert.equal(normalizeReasoningLevel('ultra'), null);
  assert.deepEqual(parseReasoningOptionText('Высокий Глубокий'), {
    level: 'high',
    label: 'Высокий',
    description: 'Глубокий'
  });
  assert.deepEqual(parseReasoningOptionText('Low Fast and efficient'), {
    level: 'low',
    label: 'Low',
    description: 'Fast and efficient'
  });
  assert.equal(parseReasoningOptionText('4 Hydrogen').level, null);
});

test('pickReasoningOption selects the requested level', () => {
  const snapshot = menuSnapshotFromHtml(GLIC_MENU_HTML);
  assert.equal(pickReasoningOption(snapshot, 'high').level, 'high');
  assert.equal(pickReasoningOption(snapshot, true).level, 'high');
  assert.equal(pickReasoningOption(snapshot, false).level, 'low');
  assert.equal(pickReasoningOption(snapshot, 'medium').label, 'Средний');
  assert.equal(pickReasoningOption(snapshot, 'ultra'), null);
  assert.equal(pickReasoningOption({ items: [], reasoning: { found: false } }, 'high'), null);
});

function fakeCdp(snapshotFn, onLevelClick = () => {}, onSwitchClick = () => {}) {
  let menuOpen = true;
  const readSnapshot = () => {
    const snapshot = snapshotFn();
    if (!menuOpen) snapshot.items = [];
    return snapshot;
  };
  return {
    async call(method, params = {}) {
      if (method === 'Input.dispatchKeyEvent') {
        if (params.key === 'Escape') menuOpen = false;
        return {};
      }
      if (method !== 'Runtime.evaluate') throw new Error(`unexpected CDP method: ${method}`);
      const expression = params.expression ?? '';
      if (expression.includes('/* glic-reasoning-level-click */')) {
        const level = expression.includes('"high"')
          ? 'high'
          : expression.includes('"medium"')
            ? 'medium'
            : 'low';
        onLevelClick(level);
        return { result: { value: { found: true, text: level } } };
      }
      if (expression.includes('/* glic-reasoning-switch-click */')) {
        onSwitchClick();
        return { result: { value: { found: true, tag: 'BUTTON' } } };
      }
      if (expression.includes('/* glic-expand-reasoning */')) {
        return { result: { value: { found: false } } };
      }
      if (expression.includes('parentLabel') && expression.includes('gem-menu-item')) {
        return { result: { value: readSnapshot() } };
      }
      if (expression.includes('hasChat')) {
        return {
          result: {
            value: {
              hasChat: true,
              loginRequired: false,
              consentRequired: false,
              url: 'https://gemini.google.com/app?hl=ru'
            }
          }
        };
      }
      if (expression.includes('bard-mode-menu-button') && expression.includes('button.click')) {
        menuOpen = true;
        return { result: { value: { found: true, text: 'Neon' } } };
      }
      throw new Error(`unexpected expression: ${expression.slice(0, 100)}`);
    }
  };
}

test('setReasoning clicks the Glic level and verifies it', async () => {
  let level = 'low';
  const cdp = fakeCdp(
    () => menuSnapshotFromHtml(glicMenuHtml(level)),
    (next) => {
      level = next;
    }
  );
  const result = await setReasoning({ cdp, level: 'high' });
  assert.equal(level, 'high');
  assert.equal(result.level, 'high');
  assert.equal(result.enabled, true);
  assert.equal(result.kind, 'levels');
  assert.equal(result.changed, true);
});

test('setReasoning boolean mapping and listReasoning', async () => {
  let level = 'low';
  const cdp = fakeCdp(
    () => menuSnapshotFromHtml(glicMenuHtml(level)),
    (next) => {
      level = next;
    }
  );
  const high = await setReasoning({ cdp, enabled: true });
  assert.equal(high.level, 'high');
  const listed = await listReasoning({ cdp, glic: true });
  assert.equal(listed.kind, 'levels');
  assert.equal(listed.level, 'high');
  assert.deepEqual(
    listed.options.map((option) => option.level),
    ['low', 'medium', 'high']
  );
  const off = await setReasoning({ cdp, enabled: false });
  assert.equal(off.level, 'low');
  assert.equal(off.enabled, false);
});

test('setReasoning rejects absent reasoning but low is a no-op', async () => {
  const cdp = fakeCdp(() =>
    menuSnapshotFromHtml(`
      <button data-test-id="bard-mode-menu-button" aria-label="Выбор режима"></button>
      <gem-menu-item role="menuitemradio" aria-checked="true" aria-disabled="false"
                     data-mode-id="mode-auto">
        <span>Авто</span><span>Адаптируется к вашим потребностям</span>
      </gem-menu-item>`)
  );
  await assert.rejects(setReasoning({ cdp, level: 'high' }), /No reasoning level or switch/);
  const low = await setReasoning({ cdp, level: 'low' });
  assert.deepEqual(low, {
    present: false,
    enabled: false,
    level: null,
    changed: false,
    kind: null
  });
});

test('setReasoning falls back to the old binary switch', async () => {
  let on = false;
  const switchHtml = `
    <button data-test-id="bard-mode-menu-button" aria-label="Выбор режима"></button>
    <gem-menu-item role="menuitemradio" aria-checked="true" aria-disabled="false" data-mode-id="mode-auto">
      <span>Авто</span><span>Адаптируется к вашим потребностям</span>
    </gem-menu-item>
    <gem-menu-item role="menuitemcheckbox">
      <span>Расширенные способности к размышлениям</span>
      <button role="switch" aria-checked="false" aria-disabled="false"></button>
    </gem-menu-item>`;
  const cdp = fakeCdp(
    () => {
      const snapshot = menuSnapshotFromHtml(switchHtml);
      snapshot.reasoning = {
        found: true,
        ariaChecked: on ? 'true' : 'false',
        ariaDisabled: 'false',
        className: on ? 'mdc-switch--checked' : 'mdc-switch',
        checked: on,
        text: 'Расширенные способности к размышлениям'
      };
      return snapshot;
    },
    () => {},
    () => {
      on = !on;
    }
  );
  const high = await setReasoning({ cdp, enabled: true });
  assert.equal(on, true);
  assert.deepEqual(high, {
    present: true,
    enabled: true,
    level: 'high',
    changed: true,
    kind: 'switch'
  });
  await assert.rejects(setReasoning({ cdp, level: 'medium' }), /binary reasoning switch/);
  const low = await setReasoning({ cdp, enabled: false });
  assert.equal(on, false);
  assert.deepEqual(low, {
    present: true,
    enabled: false,
    level: 'low',
    changed: true,
    kind: 'switch'
  });
});

test('listGeminiMenu returns models and reasoning in one menu read', async () => {
  const cdp = fakeCdp(() => menuSnapshotFromHtml(GLIC_MENU_HTML));
  const menu = await listGeminiMenu({ cdp, glic: true });
  assert.equal(menu.models.length, 4);
  assert.equal(menu.models[3].locked, true);
  assert.equal(menu.reasoning.kind, 'levels');
  assert.equal(menu.reasoning.level, 'low');
});

test('Glic defaults to off and its headers/viewport are Glic-only', async () => {
  assert.equal(DEFAULT_GEMINI_GLIC, false);
  const calls = [];
  const makeCdp = () => ({
    ws: { addEventListener() {}, removeEventListener() {} },
    call: async (method, params = {}) => {
      calls.push({ method, params });
      return {};
    }
  });
  const version = { Browser: 'Chrome/158.0.8127.108' };
  const url = 'https://gemini.google.com/app?hl=ru';

  const off = await configureGlicTarget(makeCdp(), version, url, { glic: false });
  assert.equal(off, null);
  assert.deepEqual(calls, []);

  const cdp = makeCdp();
  const clear = await configureGlicTarget(cdp, version, url, { glic: true });
  assert.equal(typeof clear, 'function');
  assert.deepEqual(
    calls.map((call) => call.method),
    ['Emulation.setDeviceMetricsOverride', 'Network.enable', 'Network.setExtraHTTPHeaders']
  );
  const headers = calls[2].params.headers;
  assert.equal(headers['X-Glic'], '1');
  assert.equal(headers['X-Glic-Chrome-Version'], '158.0.8127.108');
  assert.equal(headers['X-Glic-Chrome-Channel'], 'stable');
  clear();
  assert.equal(calls.at(-1).method, 'Network.setExtraHTTPHeaders');
  assert.deepEqual(calls.at(-1).params.headers, {});
});

test('normal mode exposes only Auto/Hydrogen/Neon and no reasoning', async () => {
  const cdp = fakeCdp(() => menuSnapshotFromHtml(NORMAL_MENU_HTML));
  const models = await listModels({ cdp, glic: false });
  assert.deepEqual(
    models.map((model) => model.label),
    ['Авто', 'Повседневные дела', 'Глубокий анализ']
  );
  assert.ok(models.every((model) => model.locked === false && model.upsell === false));

  const reasoning = await listReasoning({ cdp, glic: false });
  assert.deepEqual(reasoning, {
    present: false,
    level: null,
    options: [],
    kind: null,
    enabled: false,
    disabled: false,
    label: ''
  });

  const menu = await listGeminiMenu({ cdp, glic: false });
  assert.equal(menu.models.length, 3);
  assert.equal(menu.reasoning.present, false);
});

test('normal listModels filters locked/upsell Glic rows out', async () => {
  const cdp = fakeCdp(() => menuSnapshotFromHtml(GLIC_MENU_HTML));
  const models = await listModels({ cdp, glic: false });
  assert.deepEqual(
    models.map((model) => model.label),
    ['Авто', 'Повседневные дела', 'Глубокий анализ']
  );
  assert.ok(models.every((model) => model.enabled === true));

  const menu = await listGeminiMenu({ cdp, glic: false });
  assert.equal(menu.models.length, 3);
  assert.equal(menu.reasoning.present, false);
});

test('Glic diagnostics expose Carbon lock/upsell and reasoning levels', async () => {
  const cdp = fakeCdp(() => menuSnapshotFromHtml(GLIC_MENU_HTML));
  const models = await listModels({ cdp, glic: true });
  assert.equal(models.length, 4);
  assert.equal(models[3].locked, true);
  assert.equal(models[3].upsell, true);

  const reasoning = await listReasoning({ cdp, glic: true });
  assert.equal(reasoning.present, true);
  assert.equal(reasoning.kind, 'levels');
  assert.deepEqual(
    reasoning.options.map((option) => option.level),
    ['low', 'medium', 'high']
  );

  const menu = await listGeminiMenu({ cdp, glic: true });
  assert.equal(menu.models.length, 4);
  assert.equal(menu.reasoning.level, 'low');
});

test('isGlicUnavailableText detects the Glic chat error card', () => {
  assert.equal(
    isGlicUnavailableText('###### Ответ Gemini\n\nНе удалось подключиться к Gemini.'),
    true
  );
  assert.equal(isGlicUnavailableText('Gemini обновляется…'), true);
  assert.equal(isGlicUnavailableText("Couldn't connect to Gemini"), true);
  assert.equal(isGlicUnavailableText('работает'), false);
  assert.equal(isGlicUnavailableText(''), false);
});

test('askGemini normal mode rejects reasoning before touching CDP', async () => {
  await assert.rejects(
    askGemini('вопрос', { reasoning: true }),
    (error) => error instanceof GeminiReasoningUnavailableError && /Glic mode/.test(error.message)
  );
  await assert.rejects(
    askGemini('вопрос', { glic: false, reasoningLevel: 'high' }),
    (error) => error instanceof GeminiReasoningUnavailableError
  );
  await assert.rejects(
    askGemini('вопрос', { glic: false, reasoningLevel: 'low' }),
    /requires a CDP session/
  );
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
    readiness: composerReadinessExpression(),
    send: sendButtonCandidatesExpression(),
    submit: submitDiagnosticsExpression(),
    activation: geminiActivationExpression(),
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
  assert.ok(expressions.readiness.includes('hasFocus'));
  assert.ok(expressions.readiness.includes('contenteditable'));
  assert.ok(expressions.send.includes('send-button'));
  assert.ok(expressions.send.includes('getBoundingClientRect'));
  assert.ok(expressions.submit.includes('dialogCount'));
  assert.equal(expressions.submit.includes('innerText'), false);
  assert.equal(expressions.submit.includes('textContent'), false);
  assert.ok(expressions.activation.includes('visibilityState'));
  assert.ok(expressions.answer.includes('model-response'));
  assert.equal(expressions.answer.includes('outerHTML'), false);
  assert.equal(expressions.answerHtml.includes('outerHTML'), true);
});

test('isComposerReady requires visible+focused page and composer', () => {
  const ready = {
    found: true,
    editable: true,
    visible: true,
    focused: true,
    hasFocus: true,
    visibility: 'visible'
  };
  assert.equal(isComposerReady(ready), true);
  for (const key of ['found', 'editable', 'visible', 'focused', 'hasFocus']) {
    assert.equal(isComposerReady({ ...ready, [key]: false }), false, key);
  }
  assert.equal(isComposerReady({ ...ready, visibility: 'hidden' }), false);
  assert.equal(isComposerReady({}), false);
});

test('send selector prefers exact controls and picks visible geometry', () => {
  assert.equal(SEND_BUTTON_SELECTORS[0], 'button[data-test-id="send-button"]');
  assert.ok(SEND_BUTTON_SELECTORS.includes('button[aria-label="Отправить сообщение"]'));
  assert.ok(SEND_BUTTON_SELECTORS.includes('button[aria-label="Send message"]'));
  assert.ok(SEND_BUTTON_SELECTORS.at(-1).includes('data-test-id*="send"'));

  const candidates = [
    { visible: false, disabled: false, width: 24, height: 24 },
    { visible: true, disabled: true, width: 24, height: 24 },
    { visible: true, disabled: false, width: 0, height: 24 },
    {
      visible: true,
      disabled: false,
      width: 24,
      height: 24,
      x: 100,
      y: 200,
      selector: 'button[data-test-id="send-button"]'
    }
  ];
  assert.equal(pickSendButton(candidates).x, 100);
  assert.equal(pickSendButton([]), null);
});

test('Enter key payload includes carriage-return text', () => {
  const down = keyEventPayload('Enter', { type: 'keyDown' });
  assert.equal(down.key, 'Enter');
  assert.equal(down.text, '\r');
  assert.equal(down.unmodifiedText, '\r');
  const up = keyEventPayload('Enter', { type: 'keyUp' });
  assert.equal(up.text, undefined);
  assert.equal(up.unmodifiedText, undefined);
  assert.equal(keyEventPayload('Escape').key, 'Escape');
});

test('dispatchTrustedClick sends mouseMoved/Pressed/Released at coordinates', async () => {
  const calls = [];
  const cdp = {
    call: async (method, params = {}) => {
      calls.push({ method, params });
      return {};
    }
  };
  const ok = await dispatchTrustedClick(cdp, { x: 10.5, y: 20.5 });
  assert.equal(ok, true);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']
  );
  assert.equal(calls[1].params.type, 'mousePressed');
  assert.equal(calls[2].params.type, 'mouseReleased');
  assert.equal(calls[0].params.x, 10.5);
  assert.equal(calls[0].params.y, 20.5);
  assert.equal(await dispatchTrustedClick(cdp, {}), false);
});

test('submitViaSendControl uses a trusted mouse click on the send button', async () => {
  const calls = [];
  const cdp = {
    call: async (method, params = {}) => {
      calls.push({ method, params });
      if (
        method === 'Runtime.evaluate' &&
        params.expression.includes('/* glic-send-candidates */')
      ) {
        return {
          result: {
            value: [
              {
                selector: 'button[data-test-id="send-button"]',
                visible: true,
                disabled: false,
                x: 300,
                y: 400,
                width: 24,
                height: 24
              }
            ]
          }
        };
      }
      if (method === 'Runtime.evaluate' && params.expression.includes('/* glic-click-send */')) {
        return { result: { value: { clicked: true, selector: 'button[data-test-id="send-button"]' } } };
      }
      return {};
    }
  };
  const result = await submitViaSendControl(cdp);
  assert.equal(result.clicked, true);
  assert.equal(result.method, 'mouse');
  assert.equal(result.selector, 'button[data-test-id="send-button"]');
  assert.deepEqual(result.rect, { x: 300, y: 400, width: 24, height: 24 });
  assert.equal(calls.filter((call) => call.method === 'Input.dispatchMouseEvent').length, 3);
});

test('activateGeminiTarget uses browser Target.activateTarget and verifies focus', async () => {
  const pageCalls = [];
  const browserCalls = [];
  const page = {
    geminiTargetId: 'target-1',
    geminiBrowserWs: 'ws://browser',
    call: async (method, params = {}) => {
      pageCalls.push({ method, params });
      if (method === 'Runtime.evaluate' && params.expression.includes('/* glic-activation */')) {
        return {
          result: {
            value: { visibility: 'visible', hasFocus: true, activeTag: 'BUTTON', activeLabel: '' }
          }
        };
      }
      return {};
    }
  };
  const browser = {
    ready: async () => {},
    call: async (method, params = {}) => {
      browserCalls.push({ method, params });
      return {};
    },
    close: () => {}
  };
  const result = await activateGeminiTarget(page, { browserFactory: () => browser });
  assert.equal(result.visibility, 'visible');
  assert.deepEqual(pageCalls[0], { method: 'Page.bringToFront', params: {} });
  assert.deepEqual(pageCalls[1], {
    method: 'Emulation.setFocusEmulationEnabled',
    params: { enabled: true }
  });
  assert.deepEqual(browserCalls[0], {
    method: 'Target.activateTarget',
    params: { targetId: 'target-1' }
  });
});

test('activateGeminiTarget retries once and fails with background-tab', async () => {
  let checks = 0;
  const retryPage = {
    geminiTargetId: 'target-1',
    geminiBrowserWs: 'ws://browser',
    call: async (method, params = {}) => {
      if (method === 'Runtime.evaluate' && params.expression.includes('/* glic-activation */')) {
        checks += 1;
        return {
          result: {
            value: {
              visibility: checks === 1 ? 'hidden' : 'visible',
              hasFocus: checks > 1,
              activeTag: 'BODY',
              activeLabel: ''
            }
          }
        };
      }
      return {};
    }
  };
  const browser = {
    ready: async () => {},
    call: async () => {},
    close: () => {}
  };
  const result = await activateGeminiTarget(retryPage, {
    browserFactory: () => browser,
    retries: 1
  });
  assert.equal(checks, 2);
  assert.equal(result.visibility, 'visible');

  const hiddenPage = {
    geminiTargetId: 'target-1',
    geminiBrowserWs: 'ws://browser',
    call: async (method, params = {}) => {
      if (method === 'Runtime.evaluate' && params.expression.includes('/* glic-activation */')) {
        return {
          result: {
            value: { visibility: 'hidden', hasFocus: false, activeTag: 'BODY', activeLabel: '' }
          }
        };
      }
      return {};
    }
  };
  await assert.rejects(
    activateGeminiTarget(hiddenPage, { browserFactory: () => browser, retries: 1 }),
    (error) =>
      error instanceof GeminiDomError &&
      error.code === 'background-tab' &&
      error.details.visibilityState === 'hidden' &&
      error.details.hasFocus === false
  );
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

test('Glic answer header is stripped from the extracted answer', () => {
  const html = `
    <model-response><message-content>
      <h6>Ответ Gemini</h6>
      <p>Привет</p>
    </message-content></model-response>`;
  assert.equal(extractAnswerFromHtml(html), 'Привет');
  assert.equal(cleanAnswerText('###### Ответ Gemini\n\nПривет'), 'Привет');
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
    [new GeminiGlicUnavailableError('boom', details), 'glic-unavailable'],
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

function pageStateFixture({ hostname = 'gemini.google.com', body = '', dialogs = [], hasChat = true } = {}) {
  const doc = {
    title: 'Gemini',
    readyState: 'complete',
    body: { innerText: body },
    querySelector: (sel) => {
      if (!hasChat) return null;
      if (sel === '[data-test-id="bard-mode-menu-button"]') return { tagName: 'BUTTON' };
      if (sel.includes('textbox') || sel.includes('ql-editor')) return { tagName: 'DIV' };
      return null;
    },
    querySelectorAll: () => dialogs
  };
  const run = new Function('document', 'location', `return (${geminiPageStateExpression()})`);
  return run(doc, { href: `https://${hostname}/app/abc`, hostname });
}

function visibleDialog(text) {
  return { innerText: text, getClientRects: () => [{}] };
}

function answerSnapshotFixture({ hostname = 'gemini.google.com', answer = '', dialogs = [] } = {}) {
  const nodes = answer ? [{ innerText: answer, getClientRects: () => [{}], contains: () => false }] : [];
  const doc = {
    title: 'Gemini',
    querySelectorAll: (sel) => {
      if (sel.includes('role="dialog"')) return dialogs;
      if (sel === 'model-response') return nodes;
      return [];
    }
  };
  const run = new Function('document', 'location', `return (${answerSnapshotExpression()})`);
  return run(doc, { href: `https://${hostname}/app/abc`, hostname });
}

test('page state ignores login and consent markers that appear inside chat text', () => {
  const state = pageStateFixture({
    body: 'Прочитай файл: sign in to continue, войдите, чтобы продолжить, прежде чем перейти',
    hasChat: true
  });
  assert.equal(state.hasChat, true);
  assert.equal(state.loginRequired, false);
  assert.equal(state.consentRequired, false);
});

test('page state reports login and consent walls from hosts and visible dialogs', () => {
  assert.equal(pageStateFixture({ hostname: 'accounts.google.com', hasChat: false }).loginRequired, true);
  assert.equal(pageStateFixture({ hostname: 'consent.google.com', hasChat: false }).consentRequired, true);
  const login = pageStateFixture({ dialogs: [visibleDialog('Sign in to continue')], hasChat: false });
  assert.equal(login.loginRequired, true);
  const consent = pageStateFixture({ dialogs: [visibleDialog('Принять все')], hasChat: false });
  assert.equal(consent.consentRequired, true);
});

test('page state of a normal chat page is unchanged', () => {
  const ready = pageStateFixture({ body: 'Чем помочь?', hasChat: true });
  assert.equal(ready.hasModelButton, true);
  assert.equal(ready.hasTextbox, true);
  assert.equal(ready.hasChat, true);
  assert.equal(ready.loginRequired, false);
  assert.equal(ready.consentRequired, false);
  const blank = pageStateFixture({ hasChat: false });
  assert.equal(blank.hasChat, false);
  assert.equal(blank.loginRequired, false);
  assert.equal(blank.consentRequired, false);
});

test('answer snapshot ignores login markers that appear inside the answer text', () => {
  const snapshot = answerSnapshotFixture({
    answer: 'Вот файл: sign in to continue, войдите, чтобы продолжить, прежде чем перейти'
  });
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.loginRequired, false);
  assert.match(snapshot.text, /sign in to continue/);
});

test('answer snapshot reports login walls from the host and visible dialogs only', () => {
  assert.equal(answerSnapshotFixture({ hostname: 'accounts.google.com' }).loginRequired, true);
  assert.equal(
    answerSnapshotFixture({ answer: 'готово', dialogs: [visibleDialog('Sign in to continue')] }).loginRequired,
    true
  );
  assert.equal(answerSnapshotFixture({ answer: 'готово' }).loginRequired, false);
});

test('extractAnswerFromHtml preserves exact indentation and entities inside fenced json tool calls', () => {
  const html = `
    <model-response><message-content>
      <pre><code class="language-json">{&quot;tool_calls&quot;:[{&quot;name&quot;:&quot;replace&quot;,&quot;args&quot;:{&quot;file_path&quot;:&quot;src/a.mjs&quot;,&quot;old_string&quot;:&quot;  if (x &lt; 1 &amp;&amp; y &gt; 2) {\\n    return x;\\n  }&quot;,&quot;new_string&quot;:&quot;  if (x &lt;= 1 &amp;&amp; y &gt;= 2) {\\n    return y;\\n  }&quot;}}]}</code></pre>
    </message-content></model-response>`;
  const answer = extractAnswerFromHtml(html);
  const match = answer.match(/```json\n([\s\S]+?)\n```/);
  assert.ok(match, `expected fenced json block, got: ${answer}`);
  const parsed = JSON.parse(match[1]);
  assert.equal(parsed.tool_calls[0].args.old_string, '  if (x < 1 && y > 2) {\n    return x;\n  }');
  assert.equal(parsed.tool_calls[0].args.new_string, '  if (x <= 1 && y >= 2) {\n    return y;\n  }');
});

test('CdpClient rejects in-flight and subsequent calls when the WebSocket closes', async () => {
  class FakeSocket {
    constructor() {
      this.OPEN = 1;
      this.readyState = 1;
    }
    send() {}
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  const client = new CdpClient('ws://127.0.0.1:9666/devtools/page/1', FakeSocket);
  assert.equal(client.isOpen(), true);
  const inflight = client.call('Runtime.evaluate', { expression: '1+1' });
  client.ws.onclose();
  await assert.rejects(inflight, /CDP connection closed/);
  assert.equal(client.isOpen(), false);
  await assert.rejects(client.call('Runtime.evaluate', { expression: '1+1' }), /not open/);
});

test('askGemini runs foreground setup inside withUiLock and polls answer outside it', async () => {
  let lockHeld = false;
  let lockCalls = 0;
  let answerPollsOutsideLock = 0;
  let answerCalls = 0;
  let typed = false;
  const chatUrl = GEMINI_APP_URL + '/111';
  const host = new URL(GEMINI_APP_URL).hostname;
  const cdp = {
    call: async (method, params) => {
      if (method === 'Input.insertText') {
        typed = true;
        return {};
      }
      if (method === 'Input.dispatchKeyEvent' && params?.key === 'Enter') {
        typed = false;
        return {};
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('hasModelButton')) {
          return { result: { value: { url: chatUrl, host, hasChat: true, loginRequired: false, consentRequired: false } } };
        }
        if (expr.includes('gem-menu-item') && expr.includes('reasoning')) {
          return {
            result: {
              value: {
                button: { found: true, text: 'Глубокий анализ', ariaLabel: 'Глубокий анализ' },
                items: [{ text: 'Глубокий анализ 4 Neon', role: 'menuitemradio', ariaChecked: 'true', ariaDisabled: 'false', modeId: 'neon', hasLock: false }]
              }
            }
          };
        }
        if (expr.includes('user-query')) return { result: { value: { count: 0, lastText: '' } } };
        if (expr.includes('stopButtons')) {
          answerCalls += 1;
          if (!lockHeld) answerPollsOutsideLock += 1;
          const ready = !lockHeld;
          return {
            result: {
              value: {
                url: chatUrl,
                title: 'Gemini',
                count: ready ? 1 : 0,
                text: ready ? 'ok-answer' : '',
                html: ready ? '<model-response><message-content><p>ok-answer</p></message-content></model-response>' : '',
                busy: false,
                loginRequired: false
              }
            }
          };
        }
        if (expr.includes('visibilityState') && expr.includes('hasFocus')) {
          return { result: { value: { visibility: 'visible', hasFocus: true, found: true, editable: true, visible: true, focused: true } } };
        }
        if (expr.includes('ql-editor')) {
          return { result: { value: { found: true, text: typed ? 'hello world' : '' } } };
        }
        return { result: { value: [] } };
      }
      return {};
    }
  };
  const res = await askGemini('hello world', {
    cdp,
    model: 'neon',
    timeoutMs: 5000,
    withUiLock: async (fn) => {
      lockCalls += 1;
      lockHeld = true;
      try {
        return await fn();
      } finally {
        lockHeld = false;
      }
    }
  });
  assert.equal(lockCalls, 1);
  assert.equal(lockHeld, false);
  assert.ok(answerPollsOutsideLock >= 1);
  assert.equal(res.answer, 'ok-answer');
});

test('CdpClient ignores malformed JSON frames without crashing ws.onmessage', async () => {
  class FakeSocket {
    constructor() { this.OPEN = 1; this.readyState = 1; }
    send() {}
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const client = new CdpClient('ws://127.0.0.1:9666/devtools/page/2', FakeSocket);
  assert.doesNotThrow(() => client.ws.onmessage({ data: '{not valid json' }));
  client.close();
});
