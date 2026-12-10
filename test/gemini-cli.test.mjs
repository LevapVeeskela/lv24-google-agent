import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  UsageError,
  parseCliArgs,
  parseGeminiInvocation,
  resolveGeminiModel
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

test('parseCliArgs parses gemini models flags', () => {
  const parsed = parseCliArgs(['gemini', 'models', '--json', '--port', '9666']);
  assert.equal(parsed.command, 'gemini');
  assert.deepEqual(parsed.positional, ['models']);
  assert.deepEqual(parsed.flags, { json: true, port: 9666 });
});

test('parseCliArgs parses gemini ask model/reasoning/timeout flags', () => {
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

test('CLI --help advertises the gemini actions', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /gemini auth/);
  assert.match(result.stdout, /gemini models/);
  assert.match(result.stdout, /gemini ask/);
  assert.match(result.stdout, /gemini code/);
  assert.match(result.stdout, /never reads or exports cookies/);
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
