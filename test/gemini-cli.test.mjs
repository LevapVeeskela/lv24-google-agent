import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  UsageError,
  parseCliArgs,
  parseGeminiInvocation,
  resolveGeminiModel,
  resolveNormalChatModel,
  runGeminiAsk,
  runGeminiCode,
  runGeminiModels
} from '../src/cli.mjs';
import { GeminiModelUnavailableError } from '../src/gemini.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const REPO_DIR = fileURLToPath(new URL('..', import.meta.url));

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_DIR,
    encoding: 'utf8',
    timeout: 30000
  });
}

function capture() {
  const lines = [];
  return {
    lines,
    log: (text) => lines.push(String(text)),
    warn: (text) => lines.push(String(text))
  };
}

function makeSession(overrides = {}) {
  const state = { closed: false };
  return {
    state,
    session: {
      cdp: { id: 'fake-cdp' },
      status: 'ready',
      url: 'https://gemini.google.com/app?hl=ru',
      warnings: [],
      close: async () => {
        state.closed = true;
      },
      ...overrides
    }
  };
}

const GLIC_MENU = {
  models: [
    { label: 'Авто', model: 'Auto', description: '', enabled: true, checked: true, modeId: 'auto' },
    { label: 'Повседневные дела', model: '4 Hydrogen', description: '', enabled: true, checked: false, modeId: 'h' },
    { label: 'Глубокий анализ', model: '4 Neon', description: '', enabled: true, checked: false, modeId: 'n' },
    {
      label: 'Код и сложные задачи',
      model: '4 Carbon',
      description: 'Новинка',
      enabled: false,
      checked: false,
      modeId: 'upsell_carbon'
    }
  ],
  reasoning: {
    present: true,
    level: 'high',
    kind: 'levels',
    options: [
      { level: 'low', label: 'Низкий', description: 'Быстро и эффективно', checked: false, enabled: true },
      { level: 'medium', label: 'Средний', description: 'Умеренный', checked: false, enabled: true },
      { level: 'high', label: 'Высокий', description: 'Глубокий', checked: true, enabled: true }
    ]
  }
};

test('parseCliArgs parses gemini models flags', () => {
  const parsed = parseCliArgs(['gemini', 'models', '--json', '--port', '9666']);
  assert.equal(parsed.command, 'gemini');
  assert.deepEqual(parsed.positional, ['models']);
  assert.deepEqual(parsed.flags, { json: true, port: 9666 });
});

test('parseCliArgs parses --glic and --reasoning-level without leaking them into the prompt', () => {
  const models = parseCliArgs(['gemini', 'models', '--glic', '--json']);
  assert.deepEqual(models.flags, { glic: true, json: true });
  assert.deepEqual(models.positional, ['models']);

  const ask = parseCliArgs(['gemini', 'ask', '--reasoning-level', 'high', 'hello']);
  assert.deepEqual(ask.flags, { reasoningLevel: 'high' });
  assert.deepEqual(ask.positional, ['ask', 'hello']);
  assert.ok(!ask.positional.includes('high'));

  assert.throws(() => parseCliArgs(['gemini', 'ask', '--reasoning-level']), UsageError);
});

test('parseCliArgs parses gemini ask diagnostic flags', () => {
  const parsed = parseCliArgs([
    'gemini',
    'ask',
    'hello',
    'world',
    '--model',
    'neon',
    '--reasoning',
    '--timeout',
    '5000'
  ]);
  assert.equal(parsed.command, 'gemini');
  assert.deepEqual(parsed.positional, ['ask', 'hello', 'world']);
  assert.deepEqual(parsed.flags, { model: 'neon', reasoning: true, timeout: 5000 });
});

test('parseCliArgs parses gemini code flags and clamps max steps', () => {
  const parsed = parseCliArgs(['gemini', 'code', 'fix', 'it', '--yes', '--max-steps', '100']);
  assert.deepEqual(parsed.positional, ['code', 'fix', 'it']);
  assert.equal(parsed.flags.yes, true);
  assert.equal(parsed.flags.maxSteps, 20);
});

test('parseCliArgs rejects a missing --model value', () => {
  assert.throws(() => parseCliArgs(['gemini', 'ask', '--model']), UsageError);
});

test('parseGeminiInvocation splits action and prompt', () => {
  assert.deepEqual(parseGeminiInvocation(['auth']), { action: 'auth', prompt: '' });
  assert.deepEqual(parseGeminiInvocation(['models']), { action: 'models', prompt: '' });
  assert.deepEqual(parseGeminiInvocation(['ask', 'hello', 'world']), { action: 'ask', prompt: 'hello world' });
  assert.deepEqual(parseGeminiInvocation(['CODE', 'fix', 'tests']), { action: 'code', prompt: 'fix tests' });
  assert.throws(() => parseGeminiInvocation([]), UsageError);
  assert.throws(() => parseGeminiInvocation(['nope']), UsageError);
});

test('resolveGeminiModel normalizes aliases and rejects unknown models', () => {
  assert.equal(resolveGeminiModel(undefined, 'auto'), 'auto');
  assert.equal(resolveGeminiModel('4-neon', 'auto'), 'neon');
  assert.equal(resolveGeminiModel('deep analysis', 'auto'), 'neon');
  assert.equal(resolveGeminiModel('4 carbon', 'auto'), 'carbon');
  assert.equal(resolveGeminiModel('', 'neon'), 'neon');
  assert.throws(
    () => resolveGeminiModel('nonsense', 'auto'),
    (error) =>
      error instanceof GeminiModelUnavailableError &&
      error.code === 'model-unavailable' &&
      /Unknown Gemini model/.test(error.message) &&
      Array.isArray(error.details.available) &&
      error.details.available.includes('auto')
  );
});

test('resolveNormalChatModel allows only Auto/Hydrogen/Neon', () => {
  assert.equal(resolveNormalChatModel(undefined, 'auto'), 'auto');
  assert.equal(resolveNormalChatModel('neon', 'auto'), 'neon');
  assert.equal(resolveNormalChatModel('4 hydrogen', 'auto'), 'hydrogen');
  for (const model of ['carbon', 'flash']) {
    assert.throws(
      () => resolveNormalChatModel(model, 'auto'),
      (error) =>
        error instanceof GeminiModelUnavailableError &&
        /normal Gemini chat/.test(error.message) &&
        error.details.available.includes('neon')
    );
  }
});

test('gemini models --glic dispatches listGeminiMenu with glic and shows Carbon + levels', async () => {
  const openCalls = [];
  const listCalls = [];
  const out = capture();
  const { session, state } = makeSession();

  const result = await runGeminiModels(
    { glic: true, json: true, port: 9555 },
    {
      openGemini: async (options) => {
        openCalls.push(options);
        return session;
      },
      listGeminiMenu: async (options) => {
        listCalls.push(options);
        return GLIC_MENU;
      },
      log: out.log,
      warn: out.warn
    }
  );

  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].glic, true);
  assert.equal(openCalls[0].port, 9555);
  assert.equal(openCalls[0].keepOpen, false);
  assert.equal(openCalls[0].headless, false);
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0].glic, true);
  assert.equal(state.closed, true);
  assert.equal(result.models.length, 4);

  const payload = JSON.parse(out.lines.join('\n'));
  assert.equal(payload.ok, true);
  assert.equal(payload.glic, true);
  assert.equal(payload.models.length, 4);
  assert.equal(payload.models[3].model, '4 Carbon');
  assert.equal(payload.models[3].enabled, false);
  assert.deepEqual(payload.reasoning.options.map((option) => option.level), ['low', 'medium', 'high']);
  assert.equal(payload.reasoning.level, 'high');
  assert.ok(!out.lines.join('\n').includes('fake-cdp'));
});

test('normal gemini models dispatches glic:false and only usable models', async () => {
  const openCalls = [];
  const listCalls = [];
  const out = capture();
  const { session, state } = makeSession();
  const menu = {
    models: GLIC_MENU.models.filter((model) => model.enabled),
    reasoning: { present: false, level: null, options: [], kind: null }
  };

  await runGeminiModels(
    { json: true },
    {
      openGemini: async (options) => {
        openCalls.push(options);
        return session;
      },
      listGeminiMenu: async (options) => {
        listCalls.push(options);
        return menu;
      },
      log: out.log,
      warn: out.warn
    }
  );

  assert.equal(openCalls[0].glic, false);
  assert.equal(listCalls[0].glic, false);
  assert.equal(state.closed, true);
  const payload = JSON.parse(out.lines.join('\n'));
  assert.equal(payload.glic, false);
  assert.equal(payload.models.length, 3);
  assert.deepEqual(payload.models.map((model) => model.model), ['Auto', '4 Hydrogen', '4 Neon']);
  assert.equal(payload.reasoning.present, false);
});

test('gemini ask rejects --glic and reasoning flags before opening a session', async () => {
  let opened = 0;
  const fakeOpen = async () => {
    opened += 1;
    throw new Error('openGemini must not be called');
  };

  await assert.rejects(
    runGeminiAsk({ glic: true }, 'hello', { openGemini: fakeOpen }),
    (error) => error instanceof UsageError && /Glic mode is diagnostic/.test(error.message)
  );
  await assert.rejects(
    runGeminiAsk({ reasoning: true }, 'hello', { openGemini: fakeOpen }),
    (error) => error instanceof UsageError && /Reasoning level is a Glic/.test(error.message)
  );
  await assert.rejects(
    runGeminiAsk({ reasoningLevel: 'high' }, 'hello', { openGemini: fakeOpen }),
    (error) => error instanceof UsageError && /Normal chat supports models Auto\/Hydrogen\/Neon/.test(error.message)
  );
  assert.equal(opened, 0);
});

test('gemini code rejects --glic and reasoning flags before opening a session', async () => {
  let opened = 0;
  const fakeOpen = async () => {
    opened += 1;
    throw new Error('openGemini must not be called');
  };

  await assert.rejects(
    runGeminiCode({ glic: true }, 'task', { openGemini: fakeOpen }),
    (error) => error instanceof UsageError && /Glic mode is diagnostic/.test(error.message)
  );
  await assert.rejects(
    runGeminiCode({ reasoningLevel: 'high' }, 'task', { openGemini: fakeOpen }),
    (error) => error instanceof UsageError && /Reasoning level is a Glic/.test(error.message)
  );
  assert.equal(opened, 0);
});

test('gemini ask rejects Carbon/Flash before opening a session', async () => {
  let opened = 0;
  const fakeOpen = async () => {
    opened += 1;
    throw new Error('openGemini must not be called');
  };

  for (const model of ['carbon', 'flash']) {
    await assert.rejects(
      runGeminiAsk({ model }, 'hello', { openGemini: fakeOpen }),
      (error) => error instanceof GeminiModelUnavailableError && /normal Gemini chat/.test(error.message)
    );
  }
  assert.equal(opened, 0);
});

test('normal gemini ask passes glic:false and does not serialize backend internals', async () => {
  const openCalls = [];
  const askCalls = [];
  const out = capture();
  const { session, state } = makeSession();

  const result = await runGeminiAsk(
    { json: true, model: 'neon', port: 9555 },
    'hello',
    {
      openGemini: async (options) => {
        openCalls.push(options);
        return session;
      },
      askGemini: async (prompt, options) => {
        askCalls.push({ prompt, options });
        return {
          answer: 'работает',
          model: 'neon',
          modelLabel: '4 Neon',
          reasoning: false,
          reasoningLevel: null,
          url: 'https://gemini.google.com/app?hl=ru',
          elapsedMs: 10900,
          via: 'dom',
          srtst: 'SECRET_TOKEN',
          cookieJar: { secret: true }
        };
      },
      log: out.log,
      warn: out.warn
    }
  );

  assert.equal(openCalls[0].glic, false);
  assert.equal(askCalls.length, 1);
  assert.equal(askCalls[0].prompt, 'hello');
  assert.equal(askCalls[0].options.glic, false);
  assert.equal(askCalls[0].options.model, 'neon');
  assert.equal(state.closed, true);
  assert.equal(result.answer, 'работает');

  const text = out.lines.join('\n');
  const payload = JSON.parse(text);
  assert.equal(payload.ok, true);
  assert.equal(payload.answer, 'работает');
  assert.equal(payload.model, 'neon');
  assert.ok(!text.includes('SECRET_TOKEN'));
  assert.ok(!text.includes('srtst'));
  assert.ok(!text.includes('cookieJar'));
});

test('normal gemini code passes glic:false to askGemini', async () => {
  const openCalls = [];
  const askCalls = [];
  const out = capture();
  const { session, state } = makeSession();

  const result = await runGeminiCode(
    { json: true, yes: true, model: 'neon' },
    'task',
    {
      openGemini: async (options) => {
        openCalls.push(options);
        return session;
      },
      askGemini: async (prompt, options) => {
        askCalls.push({ prompt, options });
        return { answer: '{"final":"done"}' };
      },
      runAgent: async (task, options) => {
        await options.askFn('step prompt');
        return { final: 'done', steps: [], failed: false };
      },
      log: out.log,
      warn: out.warn
    }
  );

  assert.equal(openCalls[0].glic, false);
  assert.equal(askCalls[0].options.glic, false);
  assert.equal(askCalls[0].options.model, 'neon');
  assert.equal(state.closed, true);
  assert.equal(result.final, 'done');
  const payload = JSON.parse(out.lines.join('\n'));
  assert.equal(payload.ok, true);
  assert.equal(payload.action, 'code');
  assert.equal(payload.model, 'neon');
});

test('CLI --help advertises gemini models --glic and normal chat models only', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /gemini auth/);
  assert.match(result.stdout, /gemini models \[--glic\]/);
  assert.match(result.stdout, /gemini ask/);
  assert.match(result.stdout, /--model auto\|hydrogen\|neon/);
  assert.match(result.stdout, /gemini code/);
  assert.match(result.stdout, /--glic is diagnostic/);
  assert.doesNotMatch(result.stdout, /gemini ask[^\n]*--reasoning/);
  assert.doesNotMatch(result.stdout, /gemini code[^\n]*--reasoning/);
});

test('CLI gemini ask --json rejects --glic before opening Chrome', () => {
  const result = runCli(['gemini', 'ask', '--json', '--glic', 'hello']);
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Glic mode is diagnostic/);
  assert.match(payload.details.hint, /models --glic/);
  assert.match(result.stderr, /Hint:/);
});

test('CLI gemini code --json rejects --reasoning-level before opening Chrome', () => {
  const result = runCli(['gemini', 'code', '--json', '--reasoning-level', 'high', 'task']);
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Reasoning level is a Glic/);
  assert.match(payload.details.hint, /without --reasoning/);
  assert.ok(!JSON.stringify(payload).includes('ВОПРОС'));
});

test('CLI gemini ask --json rejects an unknown model before opening Chrome', () => {
  const result = runCli(['gemini', 'ask', '--json', '--model', 'nonsense', 'hello']);
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Unknown Gemini model/);
  assert.equal(payload.details.code, 'model-unavailable');
  assert.ok(payload.details.available.includes('auto'));
  assert.match(result.stderr, /gemini models --json/);
});

test('CLI gemini --json rejects an unknown action without touching cookies', () => {
  const result = runCli(['gemini', 'nope', '--json']);
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Unknown gemini action: nope/);
  assert.match(payload.details.hint, /auth, models, ask, code/);
});
