import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAT_SYSTEM_PROMPT,
  DEFAULT_MAX_PROMPT_CHARS,
  buildChatContext,
  buildChatPrompt,
  formatTurn,
  normalizeTurns,
  runChat,
  trimContext
} from '../src/chat.mjs';
import { parseCliArgs, UsageError } from '../src/cli.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const REPO_DIR = fileURLToPath(new URL('..', import.meta.url));

const turn = (role, content) => ({ role, content });

const noAsk = async () => {
  throw new Error('askFn was not expected');
};

function jsonEvents(out) {
  return out
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function chatWithInput(input, options) {
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let out = '';
  let err = '';

  output.on('data', (chunk) => {
    out += String(chunk);
  });
  errorOutput.on('data', (chunk) => {
    err += String(chunk);
  });

  const result = await runChat({ askFn: noAsk, input, output, errorOutput, ...options });
  await new Promise((resolve) => setImmediate(resolve));
  return { result, out, err };
}

async function chatWithFakes({ lines, ...options }) {
  const input = new PassThrough();
  const promise = chatWithInput(input, options);
  input.write(lines.map((line) => `${line}\n`).join(''));
  input.end();
  return promise;
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_DIR,
    encoding: 'utf8',
    timeout: 30000
  });
}

// --- pure chat helpers -----------------------------------------------------

test('normalizeTurns keeps only valid user/assistant turns', () => {
  assert.deepEqual(normalizeTurns(null), []);
  assert.deepEqual(
    normalizeTurns([
      { role: 'system', content: 'ignore me' },
      { role: 'user' },
      { role: 'assistant', content: '   ' },
      turn('user', 'привет'),
      turn('assistant', 'привет!')
    ]),
    [turn('user', 'привет'), turn('assistant', 'привет!')]
  );
});

test('formatTurn labels roles and keeps content', () => {
  assert.equal(formatTurn(turn('user', 'a')), 'ПОЛЬЗОВАТЕЛЬ: a');
  assert.equal(formatTurn(turn('assistant', 'b')), 'АССИСТЕНТ: b');
});

test('trimContext returns an empty list for empty or invalid input', () => {
  assert.deepEqual(trimContext([]), []);
  assert.deepEqual(trimContext(null), []);
  assert.deepEqual(trimContext([turn('user', 'x')], 0), []);
});

test('trimContext keeps all turns that fit', () => {
  const turns = [turn('user', 'один'), turn('assistant', 'два')];
  assert.deepEqual(trimContext(turns, 1000), turns);
});

test('trimContext drops oldest turns first and keeps a contiguous tail', () => {
  const turns = Array.from({ length: 20 }, (_, i) =>
    turn(i % 2 ? 'assistant' : 'user', `msg-${i} `.repeat(10))
  );
  const kept = trimContext(turns, 300);
  assert.ok(kept.length > 0);
  assert.ok(kept.length < turns.length);
  assert.equal(kept.at(-1).content, turns.at(-1).content);
  assert.deepEqual(kept, turns.slice(-kept.length));

  const rendered = kept.map(formatTurn).join('\n');
  assert.ok(rendered.length <= 300, `rendered ${rendered.length} chars`);
});

test('trimContext truncates a single oversized turn and does not mutate input', () => {
  const original = turn('user', 'x'.repeat(5000));
  const kept = trimContext([original], 100);
  assert.equal(kept.length, 1);
  assert.ok(kept[0].content.length > 0);
  assert.ok(formatTurn(kept[0]).length <= 100);
  assert.equal(original.content.length, 5000);
});

test('buildChatPrompt includes system instruction, recent turns and question', () => {
  const prompt = buildChatPrompt({
    message: 'Как дела?',
    turns: [turn('user', 'Привет'), turn('assistant', 'Привет!')],
    system: 'SYS',
    maxChars: 1000
  });
  assert.match(prompt, /^SYS/);
  assert.match(prompt, /Привет!/);
  assert.match(prompt, /ВОПРОС: Как дела\?$/);
});

test('buildChatPrompt trims long history to the character cap', () => {
  const turns = Array.from({ length: 30 }, (_, i) =>
    turn(i % 2 ? 'assistant' : 'user', `long message ${i} `.repeat(20))
  );
  const prompt = buildChatPrompt({ message: 'вопрос', turns, system: 'SYS', maxChars: 700 });
  assert.ok(prompt.length <= 700, `prompt was ${prompt.length} chars`);
  assert.match(prompt, /long message 29/);
  assert.doesNotMatch(prompt, /long message 0 /);
});

test('buildChatPrompt respects maxTurns', () => {
  const prompt = buildChatPrompt({
    message: 'q',
    turns: [turn('user', 'one'), turn('assistant', 'two'), turn('user', 'three')],
    system: 'SYS',
    maxChars: 2000,
    maxTurns: 2
  });
  assert.match(prompt, /three/);
  assert.doesNotMatch(prompt, /one/);
});

test('buildChatPrompt rejects an empty message', () => {
  assert.throws(() => buildChatPrompt({ message: '   ' }), /Chat message is empty/);
  assert.throws(() => buildChatPrompt({}), /Chat message is empty/);
});

test('buildChatPrompt uses the 7000-char default cap', () => {
  assert.equal(DEFAULT_MAX_PROMPT_CHARS, 7000);
  const turns = Array.from({ length: 50 }, (_, i) =>
    turn(i % 2 ? 'assistant' : 'user', 'y'.repeat(400))
  );
  const prompt = buildChatPrompt({ message: 'final question', turns });
  assert.ok(prompt.length <= 7000, `prompt was ${prompt.length} chars`);
  assert.ok(CHAT_SYSTEM_PROMPT.length > 0);
  assert.match(prompt, /final question$/);
});

test('buildChatContext reports the trimmed turns and their text', () => {
  const context = buildChatContext({
    turns: [turn('user', 'a'), turn('assistant', 'b')],
    system: 'SYS',
    maxChars: 1000
  });
  assert.equal(context.turns.length, 2);
  assert.equal(context.text, 'ПОЛЬЗОВАТЕЛЬ: a\nАССИСТЕНТ: b');
  assert.equal(buildChatContext({ turns: [], system: 'SYS', maxChars: 1000 }).text, '(нет)');
});

// --- CLI parsing and JSON errors ------------------------------------------

test('parseCliArgs parses flags, values and positionals', () => {
  const parsed = parseCliArgs([
    'ask',
    '--json',
    '--cookies',
    'cookies.json',
    '--lang',
    'en',
    '--timeout',
    '5000',
    'hello',
    'world'
  ]);
  assert.equal(parsed.command, 'ask');
  assert.deepEqual(parsed.flags, { json: true, cookies: 'cookies.json', lang: 'en', timeout: 5000 });
  assert.deepEqual(parsed.positional, ['hello', 'world']);
});

test('parseCliArgs maps help/version first arguments to commands', () => {
  assert.equal(parseCliArgs(['--help']).command, 'help');
  assert.equal(parseCliArgs(['-h']).command, 'help');
  assert.equal(parseCliArgs(['--version']).command, 'version');
  assert.equal(parseCliArgs([]).command, '');
});

test('parseCliArgs rejects unknown --flags instead of treating them as prompts', () => {
  assert.throws(
    () => parseCliArgs(['ask', '--jsn', 'hello']),
    (error) => error instanceof UsageError && /Unknown flag: --jsn/.test(error.message)
  );
});

test('parseCliArgs errors on missing values for all value flags', () => {
  for (const flag of ['--cookies', '--lang', '--timeout', '--wait', '--max-steps', '--port']) {
    assert.throws(() => parseCliArgs(['ask', flag]), UsageError, `${flag} at end`);
    assert.throws(() => parseCliArgs(['ask', flag, '--json']), UsageError, `${flag} before flag`);
  }
});

test('parseCliArgs clamps --max-steps to 1..20 and rejects non-finite values', () => {
  assert.equal(parseCliArgs(['agent', '--max-steps', '100']).flags.maxSteps, 20);
  assert.equal(parseCliArgs(['agent', '--max-steps', '0']).flags.maxSteps, 1);
  assert.equal(parseCliArgs(['agent', '--max-steps', '6']).flags.maxSteps, 6);
  assert.throws(() => parseCliArgs(['agent', '--max-steps', 'abc']), UsageError);
});

test('parseCliArgs validates timeout, wait and port ranges', () => {
  assert.throws(() => parseCliArgs(['ask', '--timeout', '0']), UsageError);
  assert.throws(() => parseCliArgs(['ask', '--timeout', 'abc']), UsageError);
  assert.throws(() => parseCliArgs(['auth', '--wait', '-1']), UsageError);
  assert.throws(() => parseCliArgs(['ask', '--browser', '--port', '70000']), UsageError);
  assert.throws(() => parseCliArgs(['ask', '--browser', '--port', '9444.5']), UsageError);
  assert.equal(parseCliArgs(['ask', '--browser', '--port', '9444']).flags.port, 9444);
});

test('parseCliArgs supports the -- terminator', () => {
  const parsed = parseCliArgs(['ask', '--', '--jsn', '--json', 'hello']);
  assert.equal(parsed.command, 'ask');
  assert.deepEqual(parsed.flags, {});
  assert.deepEqual(parsed.positional, ['--jsn', '--json', 'hello']);
});

test('CLI --help and -h print usage and exit 0', () => {
  for (const flag of ['--help', '-h']) {
    const result = runCli([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
    assert.match(result.stdout, /doctor/);
    assert.match(result.stdout, /headless is experimental/i);
    assert.doesNotMatch(result.stdout, /auth \[--wait 8000\] \[--headless\]/);
  }
});

test('CLI --json emits a machine-readable error for unknown flags', () => {
  const result = runCli(['ask', '--json', '--jsn', 'hello']);
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Unknown flag: --jsn/);
  assert.match(payload.details.hint, /--help/);
  assert.match(result.stderr, /Hint:/);
});

test('CLI --json emits a machine-readable error for missing cookies', () => {
  const missing = path.join(os.tmpdir(), `gagent-missing-${process.pid}-${Date.now()}.json`);
  const result = runCli(['ask', '--json', '--cookies', missing, 'hello']);
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Cookie file not found/);
  assert.match(payload.details.hint, /auth/);
});

test('doctor --json reports a pwsh check without contacting Google', () => {
  const missing = path.join(os.tmpdir(), `gagent-doctor-${process.pid}-${Date.now()}.json`);
  const result = runCli(['doctor', '--json', '--cookies', missing]);
  const report = JSON.parse(result.stdout.trim());
  const pwshCheck = report.checks.find((check) => check.name === 'pwsh');
  assert.ok(pwshCheck, 'doctor must report a pwsh check');
  assert.ok(['ok', 'warn'].includes(pwshCheck.status));
});

// --- stateful chat --------------------------------------------------------

test('stateful chat opens one session and reuses it for follow-ups', async () => {
  const calls = { opens: 0, follows: [], asks: 0 };
  const session = {
    answer: 'A1',
    turn: 1,
    srtst: 'SECRET_SRTST',
    elrc: 'SECRET_ELRC',
    folifXsrf: 'SECRET_XSRF',
    mstk: 'SECRET_MSTK',
    ei: 'SECRET_EI',
    cookieJar: { secret: 'SECRET_COOKIE' }
  };

  const openSession = async (message) => {
    calls.opens += 1;
    calls.first = message;
    return session;
  };
  const followUp = async (current, message) => {
    calls.follows.push({ current, message });
    current.turn = 2;
    return { answer: 'A2', session: current };
  };

  const { result, out } = await chatWithFakes({
    lines: ['hello', 'again', '/exit'],
    json: true,
    openSession,
    followUp,
    askFn: async () => {
      calls.asks += 1;
      return { answer: 'NOPE' };
    }
  });

  assert.equal(calls.opens, 1);
  assert.equal(calls.first, 'hello');
  assert.equal(calls.follows.length, 1);
  assert.equal(calls.follows[0].current, session);
  assert.equal(calls.follows[0].message, 'again');
  assert.equal(calls.asks, 0);

  const answers = jsonEvents(out).filter((event) => event.ok && 'answer' in event);
  assert.deepEqual(
    answers.map((event) => [event.mode, event.turn, event.answer]),
    [
      ['stateful', 1, 'A1'],
      ['stateful', 2, 'A2']
    ]
  );
  assert.equal(result.mode, 'stateful');
  assert.equal(result.turns, 4);
  for (const secret of ['SECRET_SRTST', 'SECRET_ELRC', 'SECRET_XSRF', 'SECRET_MSTK', 'SECRET_EI', 'SECRET_COOKIE', 'srtst', 'cookieJar']) {
    assert.ok(!out.includes(secret), `JSON output leaked ${secret}`);
  }
});

test('stateful /new clears the session and the local transcript', async () => {
  let opens = 0;
  let follows = 0;
  const openSession = async () => {
    opens += 1;
    return { answer: `A${opens}`, turn: 1 };
  };
  const followUp = async () => {
    follows += 1;
    throw new Error('followUp was not expected after /new');
  };

  const { result, out } = await chatWithFakes({
    lines: ['hello', '/new', 'again', '/exit'],
    json: true,
    openSession,
    followUp
  });

  assert.equal(opens, 2);
  assert.equal(follows, 0);
  const events = jsonEvents(out);
  assert.ok(events.some((event) => event.command === 'new' && event.turn === 0 && event.mode === 'stateful'));
  const answers = events.filter((event) => event.ok && 'answer' in event);
  assert.deepEqual(
    answers.map((event) => [event.mode, event.turn, event.answer]),
    [
      ['stateful', 1, 'A1'],
      ['stateful', 1, 'A2']
    ]
  );
  assert.equal(result.turns, 2);
});

test('SessionExpiredError reloads the session once and continues statefully', async () => {
  let opens = 0;
  let follows = 0;
  const openSession = async () => {
    opens += 1;
    return { answer: `A${opens}`, turn: 1 };
  };
  const followUp = async () => {
    follows += 1;
    const error = new Error('Google rejected the conversation state');
    error.code = 'session-expired';
    throw error;
  };

  const { result, out } = await chatWithFakes({
    lines: ['hello', 'again', '/exit'],
    json: true,
    openSession,
    followUp
  });

  assert.equal(opens, 2);
  assert.equal(follows, 1);
  const events = jsonEvents(out);
  assert.ok(
    events.some(
      (event) => event.event === 'session-reset' && event.mode === 'stateful' && event.turn === 2
    )
  );
  const answers = events.filter((event) => event.ok && 'answer' in event);
  assert.deepEqual(
    answers.map((event) => [event.mode, event.turn, event.answer]),
    [
      ['stateful', 1, 'A1'],
      ['stateful', 2, 'A2']
    ]
  );
  assert.equal(result.mode, 'stateful');
});

test('expired session reload failure falls back to stateless ask with history', async () => {
  let opens = 0;
  let follows = 0;
  const prompts = [];

  const openSession = async () => {
    opens += 1;
    if (opens === 1) return { answer: 'A1', turn: 1 };
    throw new Error('new session failed');
  };
  const followUp = async () => {
    follows += 1;
    const error = new Error('expired');
    error.code = 'session-expired';
    throw error;
  };
  const askFn = async (prompt) => {
    prompts.push(prompt);
    return { answer: `F${prompts.length}`, elapsedMs: 4 };
  };

  const { result, out } = await chatWithFakes({
    lines: ['hello', 'again', 'third', '/exit'],
    json: true,
    openSession,
    followUp,
    askFn
  });

  assert.equal(opens, 2);
  assert.equal(follows, 1);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /ПОЛЬЗОВАТЕЛЬ: hello/);
  assert.match(prompts[0], /АССИСТЕНТ: A1/);
  assert.match(prompts[0], /ВОПРОС: again/);
  assert.match(prompts[1], /ВОПРОС: third/);

  const events = jsonEvents(out);
  assert.ok(events.some((event) => event.event === 'fallback' && event.mode === 'fallback'));
  const answers = events.filter((event) => event.ok && 'answer' in event);
  assert.deepEqual(
    answers.map((event) => [event.mode, event.turn, event.answer]),
    [
      ['stateful', 1, 'A1'],
      ['fallback', 2, 'F1'],
      ['fallback', 3, 'F2']
    ]
  );
  assert.equal(result.mode, 'fallback');
});

test('bot-check stops the REPL with an auth hint and no fallback call', async () => {
  let opens = 0;
  let asks = 0;
  const openSession = async () => {
    opens += 1;
    const error = new Error('Google returned a bot check');
    error.name = 'GoogleRefusedError';
    error.details = { stage: 'bot-check', url: 'https://www.google.com/sorry?x=SECRET' };
    throw error;
  };
  const followUp = async () => ({ answer: 'never', session: {} });
  const askFn = async () => {
    asks += 1;
    return { answer: 'NOPE' };
  };

  const { result, out, err } = await chatWithFakes({
    lines: ['hello', 'second', '/exit'],
    json: true,
    openSession,
    followUp,
    askFn
  });

  assert.equal(opens, 1);
  assert.equal(asks, 0);
  assert.equal(result.stopped, 'bot-check');
  const events = jsonEvents(out);
  const stopped = events.find((event) => event.event === 'stopped');
  assert.ok(stopped);
  assert.equal(stopped.ok, false);
  assert.match(stopped.hint, /auth/);
  assert.ok(!events.some((event) => event.ok && 'answer' in event));
  assert.match(err, /Hint:.*auth/i);
  assert.ok(!out.includes('SECRET'));
});

test('bot-check during the stateless fallback also stops the REPL', async () => {
  let asks = 0;
  const openSession = async () => {
    throw new Error('stateful unavailable');
  };
  const followUp = async () => ({ answer: 'never', session: {} });
  const askFn = async () => {
    asks += 1;
    const error = new Error('fallback bot check');
    error.details = { stage: 'bot-check' };
    throw error;
  };

  const { result, out } = await chatWithFakes({
    lines: ['hello', 'second', '/exit'],
    json: true,
    openSession,
    followUp,
    askFn
  });

  assert.equal(asks, 1);
  assert.equal(result.stopped, 'bot-check');
  const events = jsonEvents(out);
  assert.ok(events.some((event) => event.event === 'stopped'));
  assert.ok(!events.some((event) => event.ok && 'answer' in event));
});

test('bot-check in plain stateless chat stops the REPL', async () => {
  const askFn = async () => {
    const error = new Error('bot check');
    error.details = { stage: 'bot-check' };
    throw error;
  };

  const { result, out } = await chatWithFakes({
    lines: ['hello', 'second', '/exit'],
    json: true,
    askFn
  });

  assert.equal(result.stopped, 'bot-check');
  assert.ok(jsonEvents(out).some((event) => event.event === 'stopped'));
});

test('piped input with /exit processes every line and emits one clean exit', async () => {
  let opens = 0;
  let follows = 0;
  const openSession = async () => {
    opens += 1;
    return { answer: `A${opens}`, turn: 1 };
  };
  const followUp = async (session) => {
    follows += 1;
    return { answer: 'A2', session };
  };

  const input = Readable.from(['hello\n', 'again\n', '/exit\n']);
  const { result, out, err } = await chatWithInput(input, { json: true, openSession, followUp });

  assert.equal(opens, 1);
  assert.equal(follows, 1);
  const events = jsonEvents(out);
  const answers = events.filter((event) => event.ok && 'answer' in event);
  assert.deepEqual(
    answers.map((event) => [event.mode, event.turn, event.answer]),
    [
      ['stateful', 1, 'A1'],
      ['stateful', 2, 'A2']
    ]
  );
  const exits = events.filter((event) => event.command === 'exit');
  assert.equal(exits.length, 1);
  assert.equal(exits[0].ok, true);
  assert.equal(result.stopped, null);
  assert.equal(result.exitEmitted, true);
  assert.doesNotMatch(out, /readline was closed/i);
  assert.doesNotMatch(err, /readline was closed/i);
});

test('piped EOF without /exit processes every line and exits cleanly', async () => {
  let opens = 0;
  let follows = 0;
  const openSession = async () => {
    opens += 1;
    return { answer: `A${opens}`, turn: 1 };
  };
  const followUp = async (session) => {
    follows += 1;
    return { answer: 'A2', session };
  };

  // One chunk with two lines: readline may close before the second answer is
  // written, so the buffered line must not be lost.
  const input = Readable.from(['hello\nagain\n']);
  const { result, out, err } = await chatWithInput(input, { json: true, openSession, followUp });

  assert.equal(opens, 1);
  assert.equal(follows, 1);
  const events = jsonEvents(out);
  const answers = events.filter((event) => event.ok && 'answer' in event);
  assert.deepEqual(
    answers.map((event) => [event.mode, event.turn, event.answer]),
    [
      ['stateful', 1, 'A1'],
      ['stateful', 2, 'A2']
    ]
  );
  const exits = events.filter((event) => event.command === 'exit');
  assert.equal(exits.length, 1);
  assert.equal(exits[0].ok, true);
  assert.equal(result.stopped, null);
  assert.equal(result.exitEmitted, true);
  assert.doesNotMatch(out, /readline was closed/i);
  assert.doesNotMatch(err, /readline was closed/i);
});

test('stateless chat still works without session functions', async () => {
  const prompts = [];
  const askFn = async (prompt) => {
    prompts.push(prompt);
    return { answer: `S${prompts.length}`, elapsedMs: 2 };
  };

  const { result, out } = await chatWithFakes({
    lines: ['hello', 'again', '/exit'],
    json: true,
    askFn
  });

  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /ПОЛЬЗОВАТЕЛЬ: hello/);
  assert.match(prompts[1], /АССИСТЕНТ: S1/);
  assert.match(prompts[1], /ВОПРОС: again/);

  const answers = jsonEvents(out).filter((event) => event.ok && 'answer' in event);
  assert.deepEqual(
    answers.map((event) => [event.mode, event.turn, event.answer]),
    [
      ['fallback', 1, 'S1'],
      ['fallback', 2, 'S2']
    ]
  );
  assert.equal(result.mode, 'fallback');
});
