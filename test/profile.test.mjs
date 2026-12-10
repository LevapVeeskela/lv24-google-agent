import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  analyzeFanout,
  collectProfileChecks,
  finalText,
  hasPolicyDigest,
  parseNdjson
} from '../scripts/swarm-smoke.mjs';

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
