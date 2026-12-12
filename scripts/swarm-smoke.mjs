#!/usr/bin/env node
// Swarm smoke for the LV24 Gemini CLI profile.
//
// Headless `/swarm` expansion is supported by the vendored CLI:
// nonInteractiveCli.ts:306-320 calls handleSlashCommand(), which builds a
// FileCommandLoader (nonInteractiveCliCommands.ts:43-49) and returns the
// custom command prompt as `submit_prompt`. So `-p "/swarm ..."` expands when
// swarm.toml is present in GEMINI_CLI_HOME/.gemini/commands (the launcher
// sets GEMINI_CLI_HOME; the CLI resolves ~/.gemini through it).
//
// Live mode (LV24_SMOKE_LIVE=1) is read-only: --approval-mode plan, no writes
// by the parent. Plan mode only allows the builtin subagents, so the parent
// gets a temporary `--allowed-tools invoke_agent`; write tools stay denied.
//
// The script never writes files and never prints environment values.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PROFILE_DIR = path.join(ROOT, 'profiles', 'lv24', '.gemini');
export const CLI_HOME = path.join(ROOT, '.gagent', 'gemini-cli-home');
const CLI_ENTRY = path.join(ROOT, 'bin', 'lv24-gemini.mjs');
const HEADLESS_SOURCE = path.join(ROOT, 'gemini-cli', 'packages', 'cli', 'src', 'nonInteractiveCli.ts');
const COMMANDS_SOURCE = path.join(ROOT, 'gemini-cli', 'packages', 'cli', 'src', 'nonInteractiveCliCommands.ts');
const AGENT_TOOL = 'invoke_agent';
const LIVE_GATE = 'LV24_SMOKE_LIVE';
const LIVE_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_PRINTED_TEXT = 1500;

function fail(group, name, detail) {
  return { group, name, ok: false, level: 'fail', detail };
}

function pass(group, name, detail) {
  return { group, name, ok: true, level: 'fail', detail };
}

function warn(name, detail) {
  return { group: 'cli', name, ok: false, level: 'warn', detail };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function listFiles(dir, extension) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function notLanded(file) {
  return `not landed yet: ${path.relative(ROOT, file)}`;
}

export function parseFrontmatter(text) {
  const normalized = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return null;
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return null;
  const fields = {};
  for (const line of normalized.slice(4, end).split('\n')) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    fields[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return fields;
}

function hasTomlField(text, field) {
  return new RegExp(`^\\s*${field}\\s*=`, 'm').test(text);
}

// The profile carries the policy inline: a digest section plus a pointer to
// the canonical workspace policy. No @AGENTS.workspace.md copy is required.
export function hasPolicyDigest(text) {
  const source = String(text ?? '').replace(/\r\n/g, '\n');
  const section = /^#{1,6}[^\n]*digest[^\n]*$/im.test(source);
  const pointer = /C:[\\/]0project[\\/]AGENTS\.md/i.test(source);
  return { section, pointer };
}

function readAgentNames(profileDir) {
  const agentsDir = path.join(profileDir, 'agents');
  return listFiles(agentsDir, '.md')
    .map((file) => parseFrontmatter(readText(path.join(agentsDir, file)))?.name)
    .filter((name) => typeof name === 'string' && name.length > 0);
}

export function collectProfileChecks(profileDir = DEFAULT_PROFILE_DIR) {
  const checks = [];
  const settingsPath = path.join(profileDir, 'settings.json');
  const agentsPath = path.join(profileDir, 'AGENTS.md');
  const commandsDir = path.join(profileDir, 'commands');
  const agentsDir = path.join(profileDir, 'agents');

  // Layout: every canonical file from the design spec.
  for (const [name, file] of [
    ['settings.json', settingsPath],
    ['AGENTS.md', agentsPath],
    ['commands/swarm.toml', path.join(commandsDir, 'swarm.toml')],
    ['commands/review.toml', path.join(commandsDir, 'review.toml')],
    ['agents/', agentsDir]
  ]) {
    const exists = fs.existsSync(file);
    checks.push(exists ? pass('layout', name, path.relative(ROOT, file)) : fail('layout', name, notLanded(file)));
  }

  // settings.json: valid JSON, underscore-free MCP aliases, AGENTS.md context.
  const settingsText = readText(settingsPath);
  if (settingsText !== null) {
    let settings = null;
    try {
      settings = JSON.parse(settingsText);
      checks.push(pass('settings', 'settings.json parses', 'valid JSON'));
    } catch (error) {
      checks.push(fail('settings', 'settings.json parses', `invalid JSON: ${error.message}`));
    }
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
      const servers = settings.mcpServers;
      const aliases =
        servers && typeof servers === 'object' && !Array.isArray(servers) ? Object.keys(servers) : null;
      if (!aliases || aliases.length === 0) {
        checks.push(fail('settings', 'mcpServers', 'missing or empty mcpServers object'));
      } else {
        const invalid = aliases.filter((alias) => alias.includes('_') || /\s/.test(alias) || alias.length === 0);
        checks.push(
          invalid.length === 0
            ? pass('settings', 'MCP aliases without underscores', aliases.join(', '))
            : fail('settings', 'MCP aliases without underscores', `invalid aliases: ${invalid.join(', ')}`)
        );
        const entries = Object.entries(servers);
        const withoutTools = entries
          .filter(([, server]) => {
            const tools = server?.includeTools;
            return (
              !Array.isArray(tools) ||
              tools.length === 0 ||
              tools.some((tool) => typeof tool !== 'string' || tool.trim() === '')
            );
          })
          .map(([name]) => name);
        checks.push(
          withoutTools.length === 0
            ? pass('settings', 'MCP includeTools allowlists', `${entries.length} server(s) scoped`)
            : fail('settings', 'MCP includeTools allowlists', `missing/empty includeTools: ${withoutTools.join(', ')}`)
        );
        checks.push(
          aliases.includes('filesystem')
            ? fail('settings', 'filesystem server absent', 'filesystem overlaps the workspace and must not be mounted')
            : pass('settings', 'filesystem server absent', 'workspace tools come from the CLI')
        );
      }
      const fileNames = settings.context?.fileName;
      const list = Array.isArray(fileNames) ? fileNames : typeof fileNames === 'string' ? [fileNames] : [];
      checks.push(
        list.includes('AGENTS.md')
          ? pass('settings', 'context.fileName has AGENTS.md', JSON.stringify(list))
          : fail('settings', 'context.fileName has AGENTS.md', `got ${JSON.stringify(fileNames ?? null)}`)
      );
    }
  }

  // AGENTS.md: an inline workspace-policy digest plus a pointer to the
  // canonical root policy. The @AGENTS.workspace.md copy is not required.
  const agentsText = readText(agentsPath);
  if (agentsText !== null) {
    const { section, pointer } = hasPolicyDigest(agentsText);
    const missing = [];
    if (!section) missing.push('digest section');
    if (!pointer) missing.push('pointer to C:/0project/AGENTS.md');
    checks.push(
      missing.length === 0
        ? pass('context', 'AGENTS.md carries workspace policy', 'digest section + root policy pointer')
        : fail('context', 'AGENTS.md carries workspace policy', `missing ${missing.join(', ')}`)
    );
  }

  // commands/*.toml: description, prompt and {{args}}.
  if (fs.existsSync(commandsDir)) {
    const files = listFiles(commandsDir, '.toml');
    if (files.length === 0) {
      checks.push(fail('commands', 'command files', 'commands/ has no .toml files'));
    }
    for (const file of files) {
      const text = readText(path.join(commandsDir, file));
      const missing = [];
      if (text === null || !hasTomlField(text, 'description')) missing.push('description');
      if (text === null || !hasTomlField(text, 'prompt')) missing.push('prompt');
      if (text === null || !text.includes('{{args}}')) missing.push('{{args}}');
      checks.push(
        missing.length === 0
          ? pass('commands', file, 'description, prompt, {{args}}')
          : fail('commands', file, `missing ${missing.join(', ')}`)
      );
    }
  }

  // agents/*.md: frontmatter name + description, at least two, unique names.
  if (fs.existsSync(agentsDir)) {
    const files = listFiles(agentsDir, '.md');
    if (files.length < 2) {
      checks.push(fail('agents', 'agent count', `${files.length} agent file(s), need at least 2`));
    }
    const names = [];
    for (const file of files) {
      const meta = parseFrontmatter(readText(path.join(agentsDir, file)));
      const problems = [];
      if (!meta?.name) problems.push('name');
      if (!meta?.description) problems.push('description');
      if (meta?.name) names.push(meta.name);
      checks.push(
        problems.length === 0
          ? pass('agents', file, meta.name)
          : fail('agents', file, `frontmatter missing ${problems.join(', ')}`)
      );
    }
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
    if (duplicates.length > 0) {
      checks.push(fail('agents', 'unique agent names', `duplicates: ${[...new Set(duplicates)].join(', ')}`));
    }
  }

  // Vendored CLI proof that headless -p expands slash commands.
  const headless = readText(HEADLESS_SOURCE);
  const commands = readText(COMMANDS_SOURCE);
  if (!headless || !commands) {
    checks.push(warn('headless slash expansion', 'vendored CLI sources not found; expansion not verified'));
  } else {
    const expands =
      headless.includes('isSlashCommand') &&
      headless.includes('handleSlashCommand') &&
      commands.includes('FileCommandLoader') &&
      commands.includes('submit_prompt');
    checks.push(
      expands
        ? pass('cli', 'headless slash expansion', 'nonInteractiveCli.ts:306 -> FileCommandLoader (submit_prompt)')
        : fail('cli', 'headless slash expansion', 'vendored CLI no longer expands slash commands in -p mode')
    );
  }

  return checks;
}

export function statusOf(check) {
  if (check.ok) return 'PASS';
  return check.level === 'warn' ? 'WARN' : 'FAIL';
}

function printTable(checks) {
  const headers = ['STATUS', 'GROUP', 'CHECK', 'DETAIL'];
  const rows = checks.map((check) => [
    statusOf(check),
    check.group,
    check.name,
    String(check.detail).replace(/\s+/g, ' ').slice(0, 110)
  ]);
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column].length))
  );
  const render = (row) =>
    row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]))).join('  ');
  console.log(render(headers));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of rows) console.log(render(row));
}

function counts(checks) {
  const summary = { PASS: 0, FAIL: 0, WARN: 0 };
  for (const check of checks) summary[statusOf(check)] += 1;
  return summary;
}

export function parseNdjson(text) {
  const events = [];
  let invalid = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      invalid += 1;
    }
  }
  return { events, invalid };
}

export function analyzeFanout(events) {
  const calls = [];
  const results = [];
  for (const event of events ?? []) {
    if (event?.type === 'tool_use' && event.tool_name === AGENT_TOOL) calls.push(event);
    else if (event?.type === 'tool_result') results.push(event);
  }
  const callIds = new Set(calls.map((call) => call.tool_id));
  const agentResults = results.filter((result) => callIds.has(result.tool_id));
  const startMs = (event) => Date.parse(event?.timestamp);
  const finishes = agentResults.map(startMs).filter(Number.isFinite);
  const firstFinish = finishes.length > 0 ? Math.min(...finishes) : Number.POSITIVE_INFINITY;
  const startedBeforeFinish = calls.filter((call) => {
    const started = startMs(call);
    return !Number.isFinite(started) || started < firstFinish;
  });
  const successes = agentResults.filter((result) => result.status === 'success').length;
  return {
    calls,
    results: agentResults,
    openAtFirstFinish: startedBeforeFinish.length,
    parallelStart: startedBeforeFinish.length >= 2,
    successes,
    errors: agentResults.length - successes
  };
}

export function finalText(events) {
  return (events ?? [])
    .filter((event) => event?.type === 'message' && event.role === 'assistant' && typeof event.content === 'string')
    .map((event) => event.content)
    .join('')
    .trim();
}

function redact(text) {
  return String(text ?? '')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted]')
    .replace(/(Bearer\s+)[^\s]+/gi, '$1[redacted]');
}

function pickAgents(profileDir) {
  const names = readAgentNames(profileDir);
  const preferred = ['lv24-explorer', 'lv24-verifier'].filter((name) => names.includes(name));
  const ordered = [...preferred, ...names.filter((name) => !preferred.includes(name))];
  return [...new Set(ordered)].slice(0, 2);
}

function buildTask(profileDir) {
  const agents = pickAgents(profileDir);
  if (agents.length < 2) return null;
  const repo = ROOT.replaceAll('\\', '/');
  return [
    'Run two independent read-only packages in the SAME response turn.',
    `Package A: invoke_agent agent_name="${agents[0]}" prompt="Read-only task: list the top-level entries of ${repo} and report them as a comma-separated list. Do not modify anything."`,
    `Package B: invoke_agent agent_name="${agents[1]}" prompt="Read-only task: count the .mjs files directly under ${repo}/test and report the number. Do not modify anything."`,
    'Call invoke_agent twice before waiting for either result and do not do the tasks yourself.',
    'After both return, summarize each result in one line.'
  ].join('\n');
}

function stopTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // already gone
  }
}

export function appendBoundedOutput(current, chunk, maxBytes = MAX_OUTPUT_BYTES, tailBytes = 512 * 1024) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
  const next = String(current ?? '') + text;
  if (Buffer.byteLength(next, 'utf8') <= maxBytes) return next;
  const keepBytes = Math.min(tailBytes, maxBytes);
  const buf = Buffer.from(next, 'utf8');
  let sliced = buf.subarray(Math.max(0, buf.length - keepBytes)).toString('utf8');
  const newlineIdx = sliced.indexOf('\n');
  if (newlineIdx >= 0 && newlineIdx < sliced.length - 1) {
    sliced = sliced.slice(newlineIdx + 1);
  }
  return sliced;
}

function runLive(profileDir) {
  return new Promise((resolve) => {
    const task = buildTask(profileDir);
    if (!task) {
      console.error('FAIL: fewer than two agent definitions; cannot build a two-package swarm prompt.');
      resolve(1);
      return;
    }

    const syncedSwarm = path.join(CLI_HOME, '.gemini', 'commands', 'swarm.toml');
    const profileSwarm = path.join(profileDir, 'commands', 'swarm.toml');
    let prompt;
    let form;
    if (fs.existsSync(syncedSwarm)) {
      prompt = `/swarm ${task}`;
      form = 'slash';
    } else if (fs.existsSync(profileSwarm)) {
      console.log(
        'NOTE: swarm.toml is not synced into the CLI home; /swarm would arrive literally. ' +
          'Sending the equivalent swarm prompt directly.'
      );
      prompt = task;
      form = 'direct';
    } else {
      console.error('FAIL: swarm.toml is not landed; see the dry-run table.');
      resolve(1);
      return;
    }

    const args = [
      CLI_ENTRY,
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--approval-mode',
      'plan',
      '--skip-trust',
      // Plan mode allows only builtin subagents (plan.toml); this temporary
      // user-tier allow covers custom profile agents. Write tools stay denied.
      '--allowed-tools',
      AGENT_TOOL
    ];
    console.log(`live: ${form} prompt, args: node bin/lv24-gemini.mjs -p "<swarm prompt>" ` +
      '--output-format stream-json --approval-mode plan --skip-trust --allowed-tools invoke_agent');

    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopTree(child);
    }, LIVE_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdout = appendBoundedOutput(stdout, chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr = appendBoundedOutput(stderr, chunk);
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      console.error(`FAIL: could not start the CLI: ${redact(error.message)}`);
      resolve(1);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const { events, invalid } = parseNdjson(stdout);
      const fanout = analyzeFanout(events);
      const text = finalText(events);
      const result = [...events].reverse().find((event) => event?.type === 'result');
      const ok =
        !timedOut && code === 0 && fanout.parallelStart && fanout.successes >= 2;

      console.log('');
      console.log(`exit: code=${code} signal=${signal ?? 'none'} timedOut=${timedOut} invalidJsonLines=${invalid}`);
      console.log(`invoke_agent calls: ${fanout.calls.length}, results: ${fanout.results.length}, ` +
        `successes: ${fanout.successes}, errors: ${fanout.errors}`);
      for (const call of fanout.calls) {
        const agent = call.parameters?.agent_name ?? '?';
        console.log(`  start ${call.timestamp} ${agent} (${call.tool_id})`);
      }
      for (const item of fanout.results) {
        console.log(`  done  ${item.timestamp} ${item.status} (${item.tool_id})`);
      }
      console.log(
        `parallel fan-out: ${fanout.parallelStart ? 'PASS' : 'FAIL'} ` +
          `(${fanout.openAtFirstFinish} call(s) started before the first agent finished)`
      );
      if (result?.stats) {
        console.log(`stats: tool_calls=${result.stats.tool_calls} duration_ms=${result.stats.duration_ms}`);
      }
      if (text) {
        console.log('');
        console.log('final text:');
        console.log(text.slice(-MAX_PRINTED_TEXT));
      }
      if (!ok && stderr.trim()) {
        console.log('');
        console.log('stderr tail:');
        console.log(redact(stderr.slice(-2000)));
      }
      console.log('');
      console.log(`live result: ${ok ? 'PASS' : 'FAIL'}`);
      resolve(ok ? 0 : 1);
    });
  });
}

function usage() {
  console.log('Usage: node scripts/swarm-smoke.mjs [--dry-run] [--live] [--force-live]');
  console.log(`  --dry-run    validate profiles/lv24/.gemini (default)`);
  console.log(`  --live       run the read-only swarm (requires ${LIVE_GATE}=1)`);
  console.log('  --force-live run live even when profile checks fail');
}

async function main() {
  const argv = process.argv.slice(2);
  const known = new Set(['--dry-run', '--live', '--force-live', '--help', '-h']);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length > 0) {
    console.error(`Unknown argument(s): ${unknown.join(', ')}`);
    usage();
    process.exitCode = 2;
    return;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    usage();
    return;
  }

  const forcedDry = argv.includes('--dry-run');
  const wantsLive = argv.includes('--live') || process.env[LIVE_GATE] === '1';
  if (wantsLive && process.env[LIVE_GATE] !== '1') {
    console.error(`Live mode is gated: set ${LIVE_GATE}=1 and pass --live.`);
    process.exitCode = 2;
    return;
  }
  const live = !forcedDry && wantsLive;

  console.log(`lv24 swarm smoke (${live ? 'live' : 'dry-run'})`);
  console.log(`repo: ${ROOT}`);
  console.log(`profile: ${path.relative(ROOT, DEFAULT_PROFILE_DIR)}`);

  const checks = collectProfileChecks(DEFAULT_PROFILE_DIR);
  printTable(checks);
  const summary = counts(checks);
  console.log(`summary: ${summary.PASS} pass, ${summary.FAIL} fail, ${summary.WARN} warn`);
  const headless = checks.find((check) => check.group === 'cli');
  if (headless) console.log(`headless /swarm: ${headless.ok ? 'expanded in -p mode' : headless.detail}`);

  if (!live) {
    process.exitCode = summary.FAIL > 0 ? 1 : 0;
    return;
  }

  if (summary.FAIL > 0 && !argv.includes('--force-live')) {
    console.error('');
    console.error('FAIL: profile checks failed; fix them first (or pass --force-live).');
    process.exitCode = 1;
    return;
  }

  process.exitCode = await runLive(DEFAULT_PROFILE_DIR);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
