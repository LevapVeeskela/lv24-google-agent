import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAutopilotReport,
  detectCircuitBreaker,
  extractAssistantTextFromStream,
  extractErrorSnippet,
  markTaskCompleted,
  parseAutopilotArgs,
  parseDurationSec,
  isPidAlive,
  parseTaskChecklist,
  readAutopilotState,
  runAutopilotCommand,
  writeAutopilotState
} from '../bin/lv24-gemini-autopilot.mjs';

const ndjsonMsg = (text, tools = 0) => {
  const lines = [];
  for (let i = 0; i < tools; i += 1) {
    lines.push(JSON.stringify({ type: 'tool_use', tool_name: 'read_file', tool_id: 't' + i }));
    lines.push(JSON.stringify({ type: 'tool_result', tool_id: 't' + i, status: 'success' }));
  }
  lines.push(JSON.stringify({ type: 'message', role: 'assistant', content: text, delta: true }));
  return lines.join('\n');
};

test('parseDurationSec and parseAutopilotArgs validate flags strictly', () => {
  assert.equal(parseDurationSec('30s'), 30);
  assert.equal(parseDurationSec('15m'), 900);
  assert.equal(parseDurationSec('1h'), 3600);
  assert.equal(parseDurationSec('0'), 0);
  assert.equal(parseDurationSec('bad'), null);

  assert.ok(parseAutopilotArgs([]).error);
  assert.ok(parseAutopilotArgs(['--tasks', 'a.md', '--prompt', 'hi']).error);
  assert.ok(parseAutopilotArgs(['--prompt', 'hi', '--max-runs', '999']).error);
  assert.ok(parseAutopilotArgs(['--prompt', 'hi', '--timeout', '5s']).error);

  const ok = parseAutopilotArgs(['--prompt', 'work', '--interval=1h', '--max-runs', '4', '--device', 'Home']);
  assert.equal(ok.error, null);
  assert.equal(ok.opts.intervalSec, 3600);
  assert.equal(ok.opts.maxRuns, 4);
  assert.equal(ok.opts.device, 'Home');
});

test('parseTaskChecklist and markTaskCompleted preserve line endings and flip only target line', () => {
  const md = '# Tasks\r\n- [x] Done\r\n- [ ] First\r\n- [ ] Second\r\n';
  const items = parseTaskChecklist(md);
  assert.equal(items.length, 3);
  assert.equal(items[0].checked, true);
  assert.equal(items[1].text, 'First');
  const updated = markTaskCompleted(md, items[1].lineIndex);
  assert.ok(updated.includes('- [x] First\r\n'));
  assert.ok(updated.includes('- [ ] Second\r\n'));
});

test('detectCircuitBreaker and extractAssistantTextFromStream parse signals reliably', () => {
  assert.equal(detectCircuitBreaker('unusual traffic from your computer', ''), 'bot-check');
  assert.equal(detectCircuitBreaker('', 'requires a signed-in Google account'), 'login-required');
  assert.equal(detectCircuitBreaker('All tests passed', ''), null);

  const parsed = extractAssistantTextFromStream(ndjsonMsg('Done!', 2));
  assert.equal(parsed.text, 'Done!');
  assert.equal(parsed.toolCalls, 2);
  assert.equal(parsed.toolErrors, 0);
});

test('runAutopilotCommand runs checklist tasks in one session, checks them off and writes report', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv24-ap-'));
  const tasksFile = path.join(dir, 'tasks.md');
  const reportFile = path.join(dir, 'report.md');
  fs.writeFileSync(tasksFile, '- [ ] Task A\n- [ ] Task B\n', 'utf8');
  const calls = [];
  const sleeps = [];
  try {
    const code = await runAutopilotCommand({
      root: dir,
      launcherPath: 'bin/lv24-gemini.mjs',
      cwd: dir,
      args: ['--tasks', tasksFile, '--session', 'night-1', '--interval', '10s', '--report', reportFile],
      sleep: async (ms) => { sleeps.push(ms); },
      runStep: async ({ cliArgs }) => {
        calls.push(cliArgs);
        return { exitCode: 0, timedOut: false, durationMs: 1200, stdout: ndjsonMsg('Completed step', 1), stderr: '' };
      }
    });
    assert.equal(code, 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [10000]);
    assert.ok(calls.every((a) => a.includes('--session') && a.includes('night-1')));
    assert.equal(fs.readFileSync(tasksFile, 'utf8'), '- [x] Task A\n- [x] Task B\n');
    const report = fs.readFileSync(reportFile, 'utf8');
    assert.match(report, /Status:\*\* completed/);
    assert.match(report, /Task A/);
    assert.match(report, /Task B/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runAutopilotCommand stops on stopMarker, dry-run and circuit breaker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv24-ap-stop-'));
  const report1 = path.join(dir, 'r1.md');
  const report2 = path.join(dir, 'r2.md');
  try {
    let dryCalled = 0;
    const dryCode = await runAutopilotCommand({
      root: dir, launcherPath: 'bin/lv24-gemini.mjs', cwd: dir,
      args: ['--prompt', 'Start', '--dry-run', '--json'],
      runStep: async () => { dryCalled += 1; return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 }; }
    });
    assert.equal(dryCode, 0);
    assert.equal(dryCalled, 0);

    let step = 0;
    const code1 = await runAutopilotCommand({
      root: dir, launcherPath: 'bin/lv24-gemini.mjs', cwd: dir,
      args: ['--prompt', 'Start', '--max-runs', '5', '--report', report1],
      sleep: async () => {},
      runStep: async () => {
        step += 1;
        const msg = step === 2 ? 'Finished everything. AUTOPILOT_DONE' : 'Working...';
        return { exitCode: 0, timedOut: false, durationMs: 500, stdout: ndjsonMsg(msg), stderr: '' };
      }
    });
    assert.equal(code1, 0);
    assert.equal(step, 2);
    assert.match(fs.readFileSync(report1, 'utf8'), /stop-marker:AUTOPILOT_DONE/);

    let breakerSteps = 0;
    const code2 = await runAutopilotCommand({
      root: dir, launcherPath: 'bin/lv24-gemini.mjs', cwd: dir,
      args: ['--prompt', 'Start', '--max-runs', '5', '--report', report2],
      sleep: async () => {},
      runStep: async () => {
        breakerSteps += 1;
        return { exitCode: 1, timedOut: false, durationMs: 300, stdout: '', stderr: 'CAPTCHA detected' };
      }
    });
    assert.equal(code2, 1);
    assert.equal(breakerSteps, 1);
    assert.match(fs.readFileSync(report2, 'utf8'), /circuit-breaker:bot-check/);
    assert.match(buildAutopilotReport({ session: 's', status: 'ok', stopReason: 'done', mode: 'prompt', startedAt: 'a', finishedAt: 'b', runs: [] }), /LV24 Autopilot Report/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectCircuitBreaker catches background-tab and extractErrorSnippet skips stack frames', () => {
  assert.equal(detectCircuitBreaker('', 'The Gemini tab is still in the background'), 'background-tab');
  const stackStderr = [
    'Reusing gateway on local port',
    'ApiError: {"error":{"code":412,"message":"The Gemini tab is still in the background"}}',
    '    at RetryManager.streamWithRetries (file:///C:/0project/lv24-google-agent/main/gemini-cli/bundle/chunk-EGF.js:12:34)',
    '    at async run (file:///C:/0project/lv24-google-agent/main/gemini-cli/bundle/gemini.js:55:10)'
  ].join('\n');
  const snippet = extractErrorSnippet('', stackStderr, 120);
  assert.match(snippet, /ApiError:/);
  assert.ok(!snippet.includes('streamWithRetries'));
});

test('detectCircuitBreaker ignores CAPTCHA/bot-check prose in assistant output when exitCode === 0', () => {
  assert.equal(
    detectCircuitBreaker('Audit finding I-7: Missing CAPTCHA/bot-check circuit breaker.', '', { exitCode: 0 }),
    null
  );
  assert.equal(
    detectCircuitBreaker('Audit finding', 'CAPTCHA detected on page', { exitCode: 0 }),
    'bot-check'
  );
  assert.equal(
    detectCircuitBreaker('CAPTCHA detected', '', { exitCode: 1 }),
    'bot-check'
  );
});

test('markTaskCompleted handles shifted line indexes via expectedText fallback', () => {
  const shifted = '# Header\nInserted note\n- [ ] Task A\n- [ ] Task B\n';
  const updated = markTaskCompleted(shifted, 1, 'Task A');
  assert.ok(updated.includes('Inserted note\n- [x] Task A\n- [ ] Task B\n'));
});

test('autopilot status, logs and stop manage background state safely', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv24-ap-bg-'));
  try {
    assert.equal(readAutopilotState(dir), null);
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(99999999), false);

    const logFile = path.join(dir, '.gagent', 'ap.log');
    const reportFile = path.join(dir, '.gagent', 'ap.md');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, 'line-1\nline-2\nline-3\n', 'utf8');
    fs.writeFileSync(reportFile, '# Report\n\n- **Status:** completed (tasks-finished)\n', 'utf8');
    writeAutopilotState(dir, {
      pid: 99999999,
      session: 'bg-test',
      mode: 'tasks',
      logFile,
      reportFile,
      startedAt: '2026-12-12T00:00:00.000Z'
    });
    assert.equal(readAutopilotState(dir)?.session, 'bg-test');

    assert.equal(await runAutopilotCommand({ root: dir, launcherPath: 'bin/lv24-gemini.mjs', cwd: dir, args: ['status', '--json'] }), 0);
    assert.equal(await runAutopilotCommand({ root: dir, launcherPath: 'bin/lv24-gemini.mjs', cwd: dir, args: ['logs', '-n', '2', '--json'] }), 0);
    assert.equal(await runAutopilotCommand({ root: dir, launcherPath: 'bin/lv24-gemini.mjs', cwd: dir, args: ['stop', '--json'] }), 0);
    assert.ok(readAutopilotState(dir)?.stoppedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

