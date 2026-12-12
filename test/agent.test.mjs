import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent } from '../src/agent.mjs';
import {
  buildOpenCommand,
  clampTimeout,
  executeTool,
  findDestructiveCommand,
  MAX_READ_BYTES,
  MAX_TOOL_OUTPUT,
  redactSecrets,
  resolveWorkspacePath
} from '../src/tools.mjs';

function makeWorkspace(t) {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), 'gagent-test-'));
  const cwd = path.join(container, 'workspace');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(container, 'outside.txt'), 'outside secret');
  t.after(() => fs.rmSync(container, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return { container, cwd };
}

function scriptedAsk(replies) {
  let index = 0;
  const calls = [];
  const ask = async (prompt) => {
    calls.push(prompt);
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return { answer: typeof reply === 'function' ? reply(prompt) : reply };
  };
  ask.calls = calls;
  return ask;
}

test('runAgent reads a file inside the workspace', async (t) => {
  const { cwd } = makeWorkspace(t);
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'hello workspace');
  const steps = [];
  const result = await runAgent('read note', {
    askFn: scriptedAsk(['{"tool":"read_file","args":{"path":"note.txt"}}', '{"final":"done"}']),
    cwd,
    auditLog: false,
    onStep: (step) => steps.push(step)
  });

  assert.equal(result.failed, false);
  assert.equal(result.final, 'done');
  assert.equal(steps.length, 1);
  assert.equal(steps[0].result.text, 'hello workspace');
  assert.equal(steps[0].result.bytes, Buffer.byteLength('hello workspace'));
  assert.ok(path.isAbsolute(steps[0].result.path));
  assert.ok(steps[0].result.path.endsWith('note.txt'));
  assert.match(result.steps[0], /TOOL_RESULT: .*hello workspace/);
});

test('file tools block ../ and absolute escapes from the workspace', async (t) => {
  const { container, cwd } = makeWorkspace(t);
  const outside = path.join(container, 'outside.txt');

  const relativeEscape = await executeTool({ tool: 'read_file', args: { path: '../outside.txt' } }, { cwd });
  assert.equal(relativeEscape.code, 'WORKSPACE_ESCAPE');
  assert.match(relativeEscape.error, /escapes the workspace jail/);
  assert.doesNotMatch(JSON.stringify(relativeEscape), /outside secret/);

  const absoluteEscape = await executeTool({ tool: 'read_file', args: { path: outside } }, { cwd });
  assert.equal(absoluteEscape.code, 'WORKSPACE_ESCAPE');

  const listEscape = await executeTool({ tool: 'list_dir', args: { path: '..' } }, { cwd });
  assert.equal(listEscape.code, 'WORKSPACE_ESCAPE');

  const writeEscape = await executeTool(
    { tool: 'write_file', args: { path: '../written.txt', content: 'x' } },
    { cwd, yes: true, auditLog: false }
  );
  assert.equal(writeEscape.code, 'WORKSPACE_ESCAPE');
  assert.equal(fs.existsSync(path.join(container, 'written.txt')), false);
});

test('absolute Windows system paths are blocked before reading', { skip: process.platform !== 'win32' }, async (t) => {
  const { cwd } = makeWorkspace(t);
  const result = await executeTool(
    { tool: 'read_file', args: { path: 'C:\\Windows\\win.ini' } },
    { cwd, auditLog: false }
  );
  assert.equal(result.code, 'WORKSPACE_ESCAPE');
  assert.equal(result.text, undefined);
});

test('read_file refuses files above the size limit', async (t) => {
  const { cwd } = makeWorkspace(t);
  const big = path.join(cwd, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(MAX_READ_BYTES + 1, 0x61));
  const result = await executeTool({ tool: 'read_file', args: { path: 'big.bin' } }, { cwd, auditLog: false });
  assert.equal(result.code, 'FILE_TOO_LARGE');
  assert.match(result.error, /too large/i);
  assert.equal(result.text, undefined);
});

test('runAgent reports a workspace escape but keeps the loop alive', async (t) => {
  const { cwd } = makeWorkspace(t);
  const steps = [];
  const result = await runAgent('escape', {
    askFn: scriptedAsk(['{"tool":"read_file","args":{"path":"../outside.txt"}}', '{"final":"cannot read"}']),
    cwd,
    auditLog: false,
    onStep: (step) => steps.push(step)
  });

  assert.equal(result.failed, false);
  assert.equal(result.final, 'cannot read');
  assert.equal(steps[0].result.code, 'WORKSPACE_ESCAPE');
  assert.equal(steps[0].result.text, undefined);
});

test('file tools reject junction/symlink escapes where detectable', async (t) => {
  const { container, cwd } = makeWorkspace(t);
  const outsideDir = path.join(container, 'outside-dir');
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'junction secret');
  const link = path.join(cwd, 'link-out');
  try {
    fs.symlinkSync(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`symlink creation unavailable: ${error.code}`);
    return;
  }

  const read = await executeTool({ tool: 'read_file', args: { path: 'link-out/secret.txt' } }, { cwd });
  assert.equal(read.code, 'WORKSPACE_ESCAPE');

  const write = await executeTool(
    { tool: 'write_file', args: { path: 'link-out/new.txt', content: 'x' } },
    { cwd, yes: true, auditLog: false }
  );
  assert.equal(write.code, 'WORKSPACE_ESCAPE');
  assert.equal(fs.existsSync(path.join(outsideDir, 'new.txt')), false);
});

test('resolveWorkspacePath allows paths inside and rejects outside', async (t) => {
  const { cwd } = makeWorkspace(t);
  const inside = resolveWorkspacePath('sub/../inside.txt', { cwd });
  const realCwd = fs.realpathSync.native ? fs.realpathSync.native(cwd) : fs.realpathSync(cwd);
  assert.equal(path.relative(realCwd, inside).replaceAll('\\', '/'), 'inside.txt');
  assert.throws(() => resolveWorkspacePath('../outside.txt', { cwd }), /escapes the workspace jail/);
});

test('shell without yes is refused and not executed', async (t) => {
  const { cwd } = makeWorkspace(t);
  const marker = path.join(cwd, 'marker.txt');
  const command = process.platform === 'win32'
    ? `Set-Content -Path '${marker}' -Value x`
    : `touch '${marker}'`;
  const steps = [];
  const result = await runAgent('touch marker', {
    askFn: scriptedAsk([`{"tool":"shell","args":{"command":${JSON.stringify(command)}}}`, '{"final":"blocked"}']),
    cwd,
    auditLog: false,
    onStep: (step) => steps.push(step)
  });

  assert.equal(steps[0].result.error, 'Confirmation required');
  assert.match(steps[0].result.hint, /--yes/);
  assert.equal(result.final, 'blocked');
  assert.equal(fs.existsSync(marker), false);
});

test('destructive shell commands are blocked even with yes', async (t) => {
  const { cwd } = makeWorkspace(t);
  fs.writeFileSync(path.join(cwd, 'keep.txt'), 'keep');
  const command = process.platform === 'win32'
    ? 'Remove-Item -Recurse -Force keep.txt'
    : 'rm -rf keep.txt';

  const result = await executeTool(
    { tool: 'shell', args: { command } },
    { cwd, yes: true, auditLog: false }
  );

  assert.equal(result.code, 'DESTRUCTIVE_BLOCKED');
  assert.match(result.error, /Destructive command blocked/);
  assert.equal(fs.readFileSync(path.join(cwd, 'keep.txt'), 'utf8'), 'keep');
});

test('destructive denylist recognises common commands and allows benign ones', () => {
  const blocked = [
    'format c:',
    'diskpart',
    'Remove-Item -Recurse -Force .',
    'rd /s /q C:\\temp',
    'rm -rf ./build',
    'shutdown /s /t 0',
    'reg delete HKCU\\Software\\Test /f',
    'bcdedit /enum',
    'robocopy src dst /MIR',
    'git clean -fdx'
  ];
  for (const command of blocked) {
    assert.ok(findDestructiveCommand(command), `expected blocked: ${command}`);
  }
  for (const command of ['Get-Date', 'Remove-Item temp.txt', 'del temp.txt', 'git status']) {
    assert.equal(findDestructiveCommand(command), null, `expected allowed: ${command}`);
  }
});

test('allowDestructive bypasses the denylist', async (t) => {
  const { cwd } = makeWorkspace(t);
  const command = process.platform === 'win32'
    ? "Remove-Item -Recurse -Force 'gagent-no-such-dir' -ErrorAction SilentlyContinue"
    : "rm -rf 'gagent-no-such-dir'";
  const result = await executeTool(
    { tool: 'shell', args: { command } },
    { cwd, yes: true, allowDestructive: true, auditLog: false }
  );
  assert.notEqual(result.code, 'DESTRUCTIVE_BLOCKED');
});

test('open_url command builder keeps the URL in one argv slot and avoids cmd.exe', () => {
  const url = 'https://example.com/?x=1&calc.exe';
  const built = buildOpenCommand(url);
  assert.notEqual(built.command.toLowerCase(), 'cmd.exe');
  assert.equal(built.args[built.args.length - 1], url);
  assert.equal(built.args.includes('/c'), false);
  assert.equal(built.args.filter((arg) => arg.includes('&calc.exe')).length, 1);
  if (process.platform === 'win32') {
    assert.equal(built.command, 'rundll32.exe');
    assert.deepEqual(built.args, ['url.dll,FileProtocolHandler', url]);
  }
});

test('open_url requires yes and rejects non-http(s) URLs', async (t) => {
  const { cwd } = makeWorkspace(t);

  const refused = await executeTool(
    { tool: 'open_url', args: { url: 'https://example.com/' } },
    { cwd, auditLog: false }
  );
  assert.equal(refused.error, 'Confirmation required');
  assert.match(refused.hint, /--yes/);

  const invalid = await executeTool(
    { tool: 'open_url', args: { url: 'file:///C:/Windows/System32/calc.exe' } },
    { cwd, yes: true, auditLog: false }
  );
  assert.equal(invalid.code, 'INVALID_URL');
  assert.match(invalid.error, /http\(s\)/);

  const credentials = await executeTool(
    { tool: 'open_url', args: { url: 'https://user:pass@example.com/' } },
    { cwd, yes: true, auditLog: false }
  );
  assert.equal(credentials.code, 'INVALID_URL');
});

test('timed out shell command is killed and marked', async (t) => {
  const { cwd } = makeWorkspace(t);
  const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5';
  const started = Date.now();
  const result = await executeTool(
    { tool: 'shell', args: { command, timeoutMs: 1000 } },
    { cwd, yes: true, auditLog: false }
  );
  const elapsed = Date.now() - started;
  assert.equal(result.timedOut, true);
  assert.equal(result.ok, false);
  assert.equal(result.code, null);
  assert.ok(elapsed < 4800, `timeout kill took ${elapsed}ms`);
});

test('large shell output is bounded and marked without killing the process', async (t) => {
  const { cwd } = makeWorkspace(t);
  const command = 'node -e "process.stdout.write(\'x\'.repeat(20000)); process.stderr.write(\'z\'.repeat(20000))"';
  const result = await executeTool(
    { tool: 'shell', args: { command } },
    { cwd, yes: true, auditLog: false }
  );
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout.length, MAX_TOOL_OUTPUT);
  assert.equal(result.stderr.length, MAX_TOOL_OUTPUT);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, true);
  assert.equal(result.outputLimit, true);
  assert.match(result.hint, /capture limit/);
});

test('max steps stops the loop', async (t) => {
  const { cwd } = makeWorkspace(t);
  const result = await runAgent('loop', {
    askFn: scriptedAsk(['{"tool":"shell","args":{"command":"Get-Date"}}']),
    cwd,
    maxSteps: 2,
    auditLog: false
  });

  assert.equal(result.failed, true);
  assert.match(result.final, /лимит шагов \(2\)/);
  assert.equal(result.steps.filter((line) => line.startsWith('STEP')).length, 2);
});

test('invalid JSON gets one repair attempt then fails', async (t) => {
  const { cwd } = makeWorkspace(t);
  const ask = scriptedAsk(['не JSON', 'опять не JSON']);
  const result = await runAgent('json', { askFn: ask, cwd, auditLog: false });

  assert.equal(result.failed, true);
  assert.match(result.final, /корректный JSON/);
  assert.equal(ask.calls.length, 2);
});

test('unknown tool is reported back to the model', async (t) => {
  const { cwd } = makeWorkspace(t);
  const result = await runAgent('unknown', {
    askFn: scriptedAsk(['{"tool":"teleport","args":{"path":"x"}}', '{"final":"no such tool"}']),
    cwd,
    auditLog: false
  });

  assert.equal(result.failed, false);
  assert.equal(result.final, 'no such tool');
  assert.match(result.steps[0], /Неизвестный инструмент/);
});

test('argument validation rejects missing, mistyped and unknown fields', async (t) => {
  const { cwd } = makeWorkspace(t);

  const missing = await executeTool({ tool: 'read_file', args: {} }, { cwd });
  assert.equal(missing.code, 'INVALID_ARGS');
  assert.match(missing.error, /"path" is required/);

  const unknown = await executeTool({ tool: 'list_dir', args: { path: '.', all: true } }, { cwd });
  assert.equal(unknown.code, 'INVALID_ARGS');
  assert.match(unknown.error, /unknown field "all"/);

  const wrongType = await executeTool(
    { tool: 'write_file', args: { path: 'x.txt', content: 42 } },
    { cwd, yes: true, auditLog: false }
  );
  assert.equal(wrongType.code, 'INVALID_ARGS');
  assert.match(wrongType.error, /"content" must be a string/);

  const badArgs = await executeTool({ tool: 'list_dir', args: [] }, { cwd });
  assert.equal(badArgs.code, 'INVALID_ARGS');
  assert.match(badArgs.error, /"args" must be a JSON object/);
});

test('timeoutMs is clamped to 1000..120000', () => {
  assert.equal(clampTimeout(1), 1000);
  assert.equal(clampTimeout(0), 1000);
  assert.equal(clampTimeout(999999), 120000);
  assert.equal(clampTimeout(30000), 30000);
  assert.equal(clampTimeout(undefined), 30000);
  assert.equal(clampTimeout('bogus'), 30000);
});

test('redactSecrets removes common secret shapes and keeps context', () => {
  const secrets = [
    ['token=abc123secret', 'abc123secret'],
    ['password: "hunter2"', 'hunter2'],
    ['Authorization: Bearer abcdefgh12345678', 'abcdefgh12345678'],
    ['hash 0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef'],
    ['NID=abc123def456;', 'abc123def456'],
    ['url?api_key=topsecretvalue&x=1', 'topsecretvalue'],
    ['{"access_token":"json-secret-value"}', 'json-secret-value'],
    ['{"name":"SID","value":"cookie-json-value"}', 'cookie-json-value']
  ];
  for (const [input, secret] of secrets) {
    const output = redactSecrets(input);
    assert.equal(output.includes(secret), false, `not redacted: ${input}`);
    assert.match(output, /\[REDACTED/);
  }
  const base64 = 'QWxsIHlvdXIgYmFzZSBiZWxvbmcgdG8gdXMgYW5kIG5vYm9keSBlbHNlIQ==';
  assert.equal(redactSecrets(`blob ${base64}`).includes(base64), false);
  assert.equal(redactSecrets('ordinary text stays here'), 'ordinary text stays here');
  assert.match(redactSecrets('token=abc, keep me'), /keep me/);
});

test('Windows ambiguous trailing dot/space paths are rejected', { skip: process.platform !== 'win32' }, (t) => {
  const { cwd } = makeWorkspace(t);
  assert.throws(
    () => resolveWorkspacePath('sub /outside.txt', { cwd }),
    /Windows-ambiguous/
  );
  assert.throws(
    () => resolveWorkspacePath('sub./outside.txt', { cwd }),
    /Windows-ambiguous/
  );
});

test('tool output is redacted before it reaches the model', async (t) => {
  const { cwd } = makeWorkspace(t);
  fs.writeFileSync(path.join(cwd, 'creds.txt'), 'password=super-secret-value\nhello\n');
  const steps = [];
  const result = await runAgent('read creds', {
    askFn: scriptedAsk(['{"tool":"read_file","args":{"path":"creds.txt"}}', '{"final":"read"}']),
    cwd,
    auditLog: false,
    onStep: (step) => steps.push(step)
  });

  assert.equal(result.final, 'read');
  assert.equal(steps[0].result.redacted, true);
  assert.equal(steps[0].result.text.includes('super-secret-value'), false);
  assert.match(steps[0].result.text, /hello/);
  assert.equal(result.steps[0].includes('super-secret-value'), false);
});

test('step args are redacted in onStep and history', async (t) => {
  const { cwd } = makeWorkspace(t);
  const steps = [];
  await runAgent('write', {
    askFn: scriptedAsk([
      '{"tool":"write_file","args":{"path":"out.txt","content":"token=step-secret-value"}}',
      '{"final":"ok"}'
    ]),
    cwd,
    yes: true,
    auditLog: false,
    onStep: (step) => steps.push(step)
  });

  assert.equal(steps[0].args.content.includes('step-secret-value'), false);
  assert.match(steps[0].args.content, /\[REDACTED\]/);
});

test('audit log is on by default for write_file and redacts args', async (t) => {
  const { cwd } = makeWorkspace(t);
  const result = await runAgent('audit write', {
    askFn: scriptedAsk([
      '{"tool":"write_file","args":{"path":"out.txt","content":"token=audit-secret-value"}}',
      '{"final":"ok"}'
    ]),
    cwd,
    yes: true
  });

  assert.equal(result.final, 'ok');
  const auditFile = path.join(cwd, '.gagent', 'audit.log');
  assert.ok(fs.existsSync(auditFile));
  const raw = fs.readFileSync(auditFile, 'utf8');
  assert.equal(raw.includes('audit-secret-value'), false);

  const lines = raw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].tool, 'write_file');
  assert.ok(lines[0].ts);
  assert.equal(typeof lines[0].durationMs, 'number');
  assert.match(lines[0].args.content, /omitted from audit/);
  assert.equal(lines[0].args.content.includes('audit-secret-value'), false);
  assert.equal(lines[0].result.bytes, Buffer.byteLength('token=audit-secret-value'));
  assert.equal(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf8'), 'token=audit-secret-value');
});

test('audit log records refused and blocked shell attempts', async (t) => {
  const { cwd } = makeWorkspace(t);

  const refused = await executeTool(
    { tool: 'shell', args: { command: 'Get-Date' } },
    { cwd, yes: false, auditLog: true }
  );
  assert.equal(refused.error, 'Confirmation required');

  const blocked = await executeTool(
    { tool: 'shell', args: { command: process.platform === 'win32' ? 'shutdown /s /t 0' : 'shutdown -h now' } },
    { cwd, yes: true, auditLog: true }
  );
  assert.equal(blocked.code, 'DESTRUCTIVE_BLOCKED');

  const lines = fs
    .readFileSync(path.join(cwd, '.gagent', 'audit.log'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].result.error, 'Confirmation required');
  assert.equal(lines[1].result.code, 'DESTRUCTIVE_BLOCKED');
});

test('audit log covers open_url refusals without leaking URL secrets', async (t) => {
  const { cwd } = makeWorkspace(t);
  const result = await executeTool(
    { tool: 'open_url', args: { url: 'https://example.com/?token=url-audit-secret' } },
    { cwd, yes: false }
  );
  assert.equal(result.error, 'Confirmation required');

  const raw = fs.readFileSync(path.join(cwd, '.gagent', 'audit.log'), 'utf8');
  assert.equal(raw.includes('url-audit-secret'), false);
  const line = JSON.parse(raw.trim());
  assert.equal(line.tool, 'open_url');
  assert.match(line.args.url, /\[REDACTED\]/);
});

test('auditLog false disables the audit file', async (t) => {
  const { cwd } = makeWorkspace(t);
  await runAgent('no audit', {
    askFn: scriptedAsk([
      '{"tool":"write_file","args":{"path":"out.txt","content":"x"}}',
      '{"final":"ok"}'
    ]),
    cwd,
    yes: true,
    auditLog: false
  });
  assert.equal(fs.existsSync(path.join(cwd, '.gagent')), false);
});
