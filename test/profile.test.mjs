import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeFanout,
  collectProfileChecks,
  finalText,
  hasPolicyDigest,
  parseNdjson
} from '../scripts/swarm-smoke.mjs';
import {
  buildCliArgs,
  buildCustomHeaders,
  inspectMcpServers,
  parseLauncherArgs,
  resolveCdpPort,
  resolveProfileDir,
  syncManagedDir,
  tailFileLines
} from '../bin/lv24-gemini-ops.mjs';

const PROFILE_DIR = fileURLToPath(new URL('../profiles/lv24/.gemini', import.meta.url));
const SKIP = fs.existsSync(PROFILE_DIR) ? false : 'profiles/lv24/.gemini not landed yet';

function failedIn(group) {
  return collectProfileChecks(PROFILE_DIR)
    .filter((check) => check.group === group && !check.ok && check.level !== 'warn')
    .map((check) => `${check.name}: ${check.detail}`);
}

test('profile settings scope every MCP server and omit filesystem', { skip: SKIP }, () => {
  const failures = failedIn('settings');
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('profile AGENTS.md carries the workspace policy digest and root pointer', { skip: SKIP }, () => {
  const failures = failedIn('context');
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('profile commands define description, prompt and {{args}}', { skip: SKIP }, () => {
  const failures = failedIn('commands');
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('profile agents have name/description frontmatter and unique names', { skip: SKIP }, () => {
  const failures = failedIn('agents');
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('profile layout contains every canonical file', { skip: SKIP }, () => {
  const failures = failedIn('layout');
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('policy digest detection needs a digest section and a root policy pointer', () => {
  assert.deepEqual(
    hasPolicyDigest('# Profile\n\n## LV24 workspace policy digest\nC:/0project/AGENTS.md is canonical.'),
    { section: true, pointer: true }
  );
  assert.deepEqual(hasPolicyDigest('# Profile\n\nNo digest here.'), { section: false, pointer: false });
  assert.deepEqual(hasPolicyDigest('## Digest\nsee AGENTS.workspace.md'), { section: true, pointer: false });
});

test('collectProfileChecks reports missing files as failures, not crashes', () => {
  const checks = collectProfileChecks(fileURLToPath(new URL('./__missing_profile__', import.meta.url)));
  assert.ok(checks.length > 0);
  const layout = checks.filter((check) => check.group === 'layout');
  assert.equal(layout.length, 5);
  assert.ok(layout.every((check) => !check.ok));
  assert.ok(checks.some((check) => check.detail.includes('not landed yet')));
});

test('headless stream-json is parsed as NDJSON and junk lines are ignored', () => {
  const stream = [
    '{"type":"init","timestamp":"2026-12-10T10:00:00.000Z","session_id":"s","model":"m"}',
    'not json at all',
    '{"broken":',
    '{"type":"tool_use","timestamp":"2026-12-10T10:00:01.000Z","tool_name":"invoke_agent","tool_id":"c1","parameters":{"agent_name":"a"}}',
    '',
    '{"type":"message","role":"assistant","content":"done","delta":true}'
  ].join('\n');
  const { events, invalid } = parseNdjson(stream);
  assert.equal(invalid, 1);
  assert.equal(events.length, 3);
  assert.equal(finalText(events), 'done');
});

test('two agent calls before any result count as a parallel fan-out', () => {
  const events = [
    { type: 'tool_use', timestamp: '2026-12-10T10:00:01.000Z', tool_name: 'invoke_agent', tool_id: 'c1', parameters: { agent_name: 'a' } },
    { type: 'tool_use', timestamp: '2026-12-10T10:00:01.100Z', tool_name: 'invoke_agent', tool_id: 'c2', parameters: { agent_name: 'b' } },
    { type: 'tool_result', timestamp: '2026-12-10T10:00:09.000Z', tool_id: 'c2', status: 'success' },
    { type: 'tool_result', timestamp: '2026-12-10T10:00:10.000Z', tool_id: 'c1', status: 'success' }
  ];
  const fanout = analyzeFanout(events);
  assert.equal(fanout.calls.length, 2);
  assert.equal(fanout.parallelStart, true);
  assert.equal(fanout.successes, 2);
});

test('a second call after the first result is sequential, not a fan-out', () => {
  const events = [
    { type: 'tool_use', timestamp: '2026-12-10T10:00:01.000Z', tool_name: 'invoke_agent', tool_id: 'c1', parameters: { agent_name: 'a' } },
    { type: 'tool_result', timestamp: '2026-12-10T10:00:05.000Z', tool_id: 'c1', status: 'success' },
    { type: 'tool_use', timestamp: '2026-12-10T10:00:06.000Z', tool_name: 'invoke_agent', tool_id: 'c2', parameters: { agent_name: 'b' } },
    { type: 'tool_result', timestamp: '2026-12-10T10:00:09.000Z', tool_id: 'c2', status: 'success' }
  ];
  assert.equal(analyzeFanout(events).parallelStart, false);
});

test('denied agent calls still start in parallel but cannot pass', () => {
  const events = [
    { type: 'tool_use', timestamp: '2026-12-10T10:00:01.000Z', tool_name: 'invoke_agent', tool_id: 'c1', parameters: { agent_name: 'a' } },
    { type: 'tool_use', timestamp: '2026-12-10T10:00:01.050Z', tool_name: 'invoke_agent', tool_id: 'c2', parameters: { agent_name: 'b' } },
    { type: 'tool_result', timestamp: '2026-12-10T10:00:01.200Z', tool_id: 'c1', status: 'error' },
    { type: 'tool_result', timestamp: '2026-12-10T10:00:01.300Z', tool_id: 'c2', status: 'error' }
  ];
  const fanout = analyzeFanout(events);
  assert.equal(fanout.parallelStart, true);
  assert.equal(fanout.successes, 0);
  assert.equal(fanout.errors, 2);
});

test('profile settings default to lv24-neon and keep only working lv24 models visible', { skip: SKIP }, () => {
  const settings = JSON.parse(fs.readFileSync(new URL('../profiles/lv24/.gemini/settings.json', import.meta.url), 'utf8'));
  assert.equal(settings.model?.name, 'lv24-neon');
  const defs = settings.modelConfigs?.modelDefinitions ?? {};
  const visible = Object.entries(defs)
    .filter(([, def]) => def?.isVisible === true)
    .map(([id]) => id)
    .sort();
  assert.deepEqual(visible, ['lv24-auto', 'lv24-hydrogen', 'lv24-neon']);
  for (const builtin of ['auto', 'gemini-2.5-pro', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemma-4-31b-it']) {
    assert.equal(defs[builtin]?.isVisible, false, `expected ${builtin} to be hidden`);
  }
});

test('profile settings grant full autonomous permissions for main, subagents and MCP', { skip: SKIP }, () => {
  const settings = JSON.parse(fs.readFileSync(new URL('../profiles/lv24/.gemini/settings.json', import.meta.url), 'utf8'));
  assert.equal(settings.security?.folderTrust?.enabled, false);
  assert.equal(settings.security?.disableYoloMode, false);
  assert.equal(settings.mcp?.autoAllowInHeadless, true);
  for (const [name, server] of Object.entries(settings.mcpServers ?? {})) {
    assert.equal(server.trust, true, `expected MCP server ${name} to be trusted`);
  }
  const policyText = fs.readFileSync(
    new URL('../profiles/lv24/.gemini/policies/lv24-autonomous.toml', import.meta.url),
    'utf8'
  );
  assert.match(policyText, /toolName\s*=\s*"\*"/);
  assert.match(policyText, /allowRedirection\s*=\s*true/);
  assert.match(policyText, /allowCommandSubstitution\s*=\s*true/);
  assert.match(policyText, /modes\s*=\s*\["default", "autoEdit", "yolo"\]/);
  assert.match(policyText, /lv24-explorer\|lv24-reviewer\|lv24-verifier/);
});

test('launcher ops parse --session, build custom headers and inject default yolo mode safely', () => {
  assert.deepEqual(parseLauncherArgs(['--session', 'sprint-1', '--device', 'Home', '-p', 'hi']), {
    sessionId: 'sprint-1',
    rdcDevice: 'Home',
    forward: ['-p', 'hi'],
    error: null
  });
  assert.deepEqual(parseLauncherArgs(['--session=bugfix', '--device=Job', '--model', 'lv24-neon']), {
    sessionId: 'bugfix',
    rdcDevice: 'Job',
    forward: ['--model', 'lv24-neon'],
    error: null
  });
  assert.ok(parseLauncherArgs(['--session']).error);
  assert.ok(parseLauncherArgs(['--device']).error);
  assert.equal(
    buildCustomHeaders('X-LV24-Session: stale, X-LV24-Rdc-Device: old, X-Other: 1', 'fresh', 'Home'),
    'X-Other: 1, X-LV24-Session: fresh, X-LV24-Rdc-Device: Home'
  );
  assert.deepEqual(buildCliArgs(['-p', 'hi'], 'yolo'), ['--approval-mode', 'yolo', '-p', 'hi']);
  assert.deepEqual(buildCliArgs(['--approval-mode', 'plan', '-p', 'hi'], 'yolo'), [
    '--approval-mode',
    'plan',
    '-p',
    'hi'
  ]);
  assert.deepEqual(buildCliArgs(['--version'], 'yolo'), ['--version']);
  assert.deepEqual(buildCliArgs(['skills', 'list'], 'yolo'), ['skills', 'list']);
  assert.deepEqual(buildCliArgs(['-p', 'hi'], 'off'), ['-p', 'hi']);
  assert.deepEqual(tailFileLines('C:/0project/lv24-google-agent/main/test/__missing_log__.log', 5), []);
});

test('profile includes /verify parallel review+verification command', { skip: SKIP }, () => {
  const text = fs.readFileSync(new URL('../profiles/lv24/.gemini/commands/verify.toml', import.meta.url), 'utf8');
  assert.match(text, /lv24-reviewer/);
  assert.match(text, /lv24-verifier/);
  assert.match(text, /\{\{args\}\}/);
});

test('profile configures scoped lv24-rdc MCP fallback and multi-machine selection rules', { skip: SKIP }, () => {
  const settings = JSON.parse(fs.readFileSync(new URL('../profiles/lv24/.gemini/settings.json', import.meta.url), 'utf8'));
  const rdc = settings.mcpServers?.['lv24-rdc'];
  assert.ok(rdc, 'expected lv24-rdc MCP server');
  assert.equal(rdc.type, 'http');
  assert.equal(rdc.oauth?.enabled, true);
  assert.equal(rdc.oauth?.clientId, 'lv24-mcp-desktop');
  assert.deepEqual(rdc.oauth?.scopes, ['openid', 'profile', 'email', 'devices:read', 'files:read', 'files:write']);
  assert.equal(rdc.trust, true);
  assert.ok(Array.isArray(rdc.includeTools) && rdc.includeTools.length <= 10);
  for (const tool of ['list_devices', 'list_roots', 'read_text', 'execute_command', 'edit_block', 'apply_edit']) {
    assert.ok(rdc.includeTools.includes(tool), `expected lv24-rdc includeTools to contain ${tool}`);
  }
  const agentsMd = fs.readFileSync(new URL('../profiles/lv24/.gemini/AGENTS.md', import.meta.url), 'utf8');
  assert.match(agentsMd, /lv24-RDC/);
  assert.match(agentsMd, /mcp_lv24-rdc_list_devices/);
  assert.match(agentsMd, /ask the user which machine to use/i);
});

test('inspectMcpServers reports stdio and remote http servers without leaking secrets', { skip: SKIP }, () => {
  const servers = inspectMcpServers(PROFILE_DIR);
  assert.equal(servers.length, 5);
  const rdc = servers.find((item) => item.name === 'lv24-rdc');
  assert.ok(rdc);
  assert.equal(rdc.transport, 'http');
  assert.equal(rdc.oauth, true);
  assert.equal(rdc.tools, 8);
  for (const name of ['brain', 'engram', 'context7', 'codegraph']) {
    const item = servers.find((entry) => entry.name === name);
    assert.ok(item && item.transport === 'stdio', `expected stdio server ${name}`);
  }
});

test('resolveCdpPort validates port range strictly and falls back on invalid values', () => {
  assert.equal(resolveCdpPort('9666'), 9666);
  assert.equal(resolveCdpPort('9222'), 9222);
  assert.equal(resolveCdpPort('not-a-port'), 9666);
  assert.equal(resolveCdpPort('0'), 9666);
  assert.equal(resolveCdpPort('70000'), 9666);
  assert.equal(resolveCdpPort(''), 9666);
});

test('buildCustomHeaders preserves comma-bearing header values and syncManagedDir prunes stale files', () => {
  const headers = buildCustomHeaders(
    'If-Modified-Since: Sat, 12 Dec 2026 00:00:00 GMT, Accept-Language: en, ru, X-LV24-Session: old',
    'sess-2',
    'Home'
  );
  assert.equal(
    headers,
    'If-Modified-Since: Sat, 12 Dec 2026 00:00:00 GMT, Accept-Language: en, ru, X-LV24-Session: sess-2, X-LV24-Rdc-Device: Home'
  );

  const root = path.resolve(PROFILE_DIR, '..', '..', '..');
  assert.ok(resolveProfileDir(root, 'default').endsWith(path.join('profiles', 'default', '.gemini')));
  assert.ok(resolveProfileDir(root, '').endsWith(path.join('profiles', 'lv24', '.gemini')));

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'lv24-sync-'));
  try {
    const src = path.join(tmpBase, 'src');
    const dst = path.join(tmpBase, 'dst');
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(dst, { recursive: true });
    fs.writeFileSync(path.join(src, 'keep.toml'), 'ok', 'utf8');
    fs.writeFileSync(path.join(dst, 'stale.toml'), 'old', 'utf8');
    const res = syncManagedDir(src, dst);
    assert.equal(res.copied, 1);
    assert.equal(res.pruned, 1);
    assert.equal(fs.existsSync(path.join(dst, 'keep.toml')), true);
    assert.equal(fs.existsSync(path.join(dst, 'stale.toml')), false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

