#!/usr/bin/env node
// Gateway-reuse regression smoke for bin/lv24-gemini.mjs.
//
// Default mode starts gateway/server.mjs on an isolated localhost port, then
// runs the launcher with `--version`. A second CLI invocation must reuse the
// already running gateway ("Reusing gateway") instead of trying to bind the
// port a second time. The notice belongs on stderr: stdout stays clean for
// `-p --output-format stream-json`. The gateway must survive the launcher and
// is stopped afterwards by exact PID only.
//
// --race mode starts NO gateway and launches two `--version` processes at the
// same time on a free port. Both must exit 0, exactly one gateway process must
// have served the port during the race (identified through netstat and its
// command line, never a wildcard), and at least one launcher must report reuse.
// The owning launcher stops its gateway on exit by design, so a gateway still
// present afterwards is stopped here by exact PID.
//
// Localhost only: the gateway is never asked for a prompt, so no Chrome and no
// Google request happens. The vendored CLI runs `--version` and exits.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY = path.join(ROOT, 'gateway', 'server.mjs');
const LAUNCHER = path.join(ROOT, 'bin', 'lv24-gemini.mjs');
const LOG = path.join(ROOT, 'tmp', 'launcher-smoke-gateway.log');

const DEFAULT_PORT = 9878;
const PORT_ENV = 'LV24_SMOKE_PORT';
const GATEWAY_READY_TIMEOUT_MS = 15000;
const LAUNCHER_TIMEOUT_MS = 60000;
const RACE_POLL_MS = 100;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const REUSE_MARKER = 'Reusing gateway';
const RACE_MARKER = /Reusing gateway|another launcher/i;

function append(current, chunk) {
  if (current.length >= MAX_OUTPUT_BYTES) return current;
  return current + chunk.toString('utf8');
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True when the process exists (EPERM means it exists but is not ours). */
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Stop one exact process tree; never a wildcard. */
function stopExactPid(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/** Can we bind 127.0.0.1:<port> right now? */
function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (error) => resolve({ ok: false, reason: error.code || error.message }));
    server.listen({ host: '127.0.0.1', port }, () => {
      server.close(() => resolve({ ok: true }));
    });
  });
}

/** Listening PIDs on <port>; null when the platform probe itself failed. */
function listeningPids(port) {
  if (process.platform === 'win32') {
    const result = spawnSync('netstat', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
    const pids = new Set();
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
      if (match && Number(match[1]) === port) pids.add(Number(match[2]));
    }
    return [...pids];
  }
  const result = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    encoding: 'utf8'
  });
  if (result.error) return null;
  return [...new Set((result.stdout || '').split(/\s+/).filter(Boolean).map(Number))].filter((pid) =>
    Number.isInteger(pid)
  );
}

/** Command line for a live PID; null when unavailable (for example, already gone). */
function commandLineAsync(pid) {
  return new Promise((resolve) => {
    const args =
      process.platform === 'win32'
        ? [
            '-NoProfile',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`
          ]
        : ['-p', String(pid), '-o', 'command='];
    const command = process.platform === 'win32' ? 'powershell' : 'ps';
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output = append(output, chunk);
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 && output.trim() ? output.trim() : null));
  });
}

function isGatewayCommandLine(command) {
  if (!command) return false;
  const normalized = command.replaceAll('\\', '/').toLowerCase();
  return normalized.includes('gateway/server.mjs') && normalized.includes('node');
}

/**
 * Poll until 127.0.0.1:<port> accepts a TCP connection, or the gateway dies,
 * or the timeout expires.
 */
function waitForTcp(port, timeoutMs, isDead) {
  const started = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      if (isDead()) {
        resolve({ ok: false, reason: 'gateway exited before it accepted connections' });
        return;
      }
      const socket = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const retry = (reason) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (Date.now() - started >= timeoutMs) {
          resolve({ ok: false, reason: `no TCP accept within ${timeoutMs} ms (${reason})` });
          return;
        }
        setTimeout(attempt, 200);
      };
      socket.setTimeout(1000);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({ ok: true, waitedMs: Date.now() - started });
      });
      socket.once('error', () => retry('connection refused'));
      socket.once('timeout', () => retry('connect timeout'));
    };
    attempt();
  });
}

function logTail(lines = 12) {
  try {
    return fs
      .readFileSync(LOG, 'utf8')
      .trimEnd()
      .split(/\r?\n/)
      .slice(-lines)
      .join('\n');
  } catch {
    return '';
  }
}

function printLogTail() {
  const tail = logTail();
  if (!tail) return;
  console.log('  gateway log tail:');
  for (const line of tail.split('\n')) console.log(`    ${line}`);
}

/** Run `node bin/lv24-gemini.mjs --version` against the given port. */
function runLauncher(port, args = ['--version']) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [LAUNCHER, ...args], {
      cwd: ROOT,
      env: { ...process.env, LV24_GATEWAY_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    const state = { stdout: '', stderr: '' };
    let settled = false;
    let timedOut = false;

    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...state,
        output: `${state.stdout}\n${state.stderr}`,
        code,
        signal,
        timedOut,
        spawnError
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopExactPid(child.pid);
    }, LAUNCHER_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      state.stdout = append(state.stdout, chunk);
    });
    child.stderr.on('data', (chunk) => {
      state.stderr = append(state.stderr, chunk);
    });
    child.on('error', (error) => finish(null, null, error.message));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

function usage() {
  console.log('Usage: node scripts/launcher-smoke.mjs [--race] [--help]');
  console.log('Default: starts gateway/server.mjs, then runs');
  console.log('`node bin/lv24-gemini.mjs --version` and checks that the reuse notice goes');
  console.log('to stderr (stdout stays clean) and that the gateway is left alive.');
  console.log('--race: starts no gateway; launches two --version processes concurrently and');
  console.log('checks both exit 0, exactly one gateway serves the port and reuse is reported.');
  console.log('Localhost only: no Chrome, no Google, no prompt.');
  console.log(`  ${PORT_ENV}   gateway port (default ${DEFAULT_PORT})`);
  console.log(`  log          ${path.relative(ROOT, LOG)}`);
  console.log('Exit: 0 all checks pass, 1 otherwise.');
}

async function runDefault(port, check) {
  let gatewayChild = null;
  let gatewayPid = null;
  let gatewayExit = null;
  let gatewaySpawnError = null;
  let logStream = null;
  let stopped = false;

  const stopGateway = () => {
    if (stopped) return;
    stopped = true;
    stopExactPid(gatewayPid);
    gatewayPid = null;
  };

  process.once('SIGINT', () => {
    stopGateway();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    stopGateway();
    process.exit(143);
  });

  try {
    const probe = await canBind(port);
    if (!probe.ok) {
      check(
        `port ${port} is free`,
        false,
        `${probe.reason}; set ${PORT_ENV} to a free port (for example ${PORT_ENV}=9879)`
      );
      check('gateway listens on 127.0.0.1', false, `blocked: port ${port} is busy`);
      check('launcher exit code 0', false, 'blocked: gateway did not start');
      check('stderr reports gateway reuse', false, 'blocked: gateway did not start');
      check('stdout stays clean (no reuse notice)', false, 'blocked: gateway did not start');
      check('gateway still alive after launcher exit', false, 'blocked: gateway did not start');
      return;
    }
    check(`port ${port} is free`, true);

    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    logStream = fs.createWriteStream(LOG, { flags: 'w' });
    gatewayChild = spawn(process.execPath, [GATEWAY], {
      cwd: ROOT,
      env: { ...process.env, LV24_GATEWAY_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    gatewayPid = gatewayChild.pid ?? null;
    gatewayChild.stdout.pipe(logStream, { end: false });
    gatewayChild.stderr.pipe(logStream, { end: false });
    gatewayChild.on('error', (error) => {
      gatewaySpawnError = error.message;
    });
    gatewayChild.on('exit', (code, signal) => {
      gatewayExit = { code, signal };
      try {
        logStream.end();
      } catch {
        // stream already closed
      }
    });

    const ready = await waitForTcp(
      port,
      GATEWAY_READY_TIMEOUT_MS,
      () => gatewayExit !== null || gatewaySpawnError !== null
    );

    if (!ready.ok) {
      const exitInfo = gatewayExit
        ? `, exit code ${gatewayExit.code}`
        : gatewaySpawnError
          ? `, spawn error: ${gatewaySpawnError}`
          : '';
      check('gateway listens on 127.0.0.1', false, `${ready.reason}${exitInfo}`);
      printLogTail();
      check('launcher exit code 0', false, 'blocked: gateway did not start');
      check('stderr reports gateway reuse', false, 'blocked: gateway did not start');
      check('stdout stays clean (no reuse notice)', false, 'blocked: gateway did not start');
      check('gateway still alive after launcher exit', false, 'blocked: gateway did not start');
      return;
    }
    check('gateway listens on 127.0.0.1', true, `pid ${gatewayPid}, ${ready.waitedMs} ms`);

    const launch = await runLauncher(port);
    const reuseOnStderr =
      launch.stderr.split(/\r?\n/).find((line) => line.includes(REUSE_MARKER)) ?? '';
    const reuseOnStdout =
      launch.stdout.split(/\r?\n/).find((line) => line.includes(REUSE_MARKER)) ?? '';

    const exitDetail = launch.timedOut
      ? `timed out after ${LAUNCHER_TIMEOUT_MS} ms`
      : launch.spawnError
        ? `spawn error: ${launch.spawnError}`
        : `exit ${launch.code}, signal ${launch.signal ?? 'none'}`;
    check('launcher exit code 0', !launch.timedOut && !launch.spawnError && launch.code === 0, exitDetail);
    check(
      'stderr reports gateway reuse',
      reuseOnStderr !== '',
      reuseOnStderr || `"${REUSE_MARKER}" not found on stderr`
    );
    check(
      'stdout stays clean (no reuse notice)',
      reuseOnStdout === '',
      reuseOnStdout ? `unexpected stdout line: ${reuseOnStdout}` : 'no reuse notice on stdout'
    );
    check(
      'gateway still alive after launcher exit',
      gatewayExit === null && isAlive(gatewayPid),
      `pid ${gatewayPid}`
    );

    if (launch.code !== 0 && launch.stderr.trim()) {
      console.log('  launcher stderr tail:');
      for (const line of launch.stderr.trimEnd().split(/\r?\n/).slice(-8)) {
        console.log(`    ${line}`);
      }
    }
  } finally {
    stopGateway();
    try {
      logStream?.end();
    } catch {
      // already closed
    }
  }
}

async function runRace(port, check) {
  const racePids = new Set();
  const commands = new Map();
  let maxConcurrent = 0;
  let pollError = null;
  let polling = false;

  const noteSnapshot = () => {
    const pids = listeningPids(port);
    if (pids === null) {
      pollError = 'could not read the listening process list';
      return;
    }
    maxConcurrent = Math.max(maxConcurrent, pids.length);
    for (const pid of pids) {
      racePids.add(pid);
      if (!commands.has(pid)) commands.set(pid, commandLineAsync(pid));
    }
  };

  const stopRaceGateways = () => {
    for (const pid of racePids) stopExactPid(pid);
    racePids.clear();
  };

  process.once('SIGINT', () => {
    stopRaceGateways();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    stopRaceGateways();
    process.exit(143);
  });

  let timer = null;
  try {
    const probe = await canBind(port);
    if (!probe.ok) {
      check(
        `race: port ${port} is free before start`,
        false,
        `${probe.reason}; set ${PORT_ENV} to a free port (for example ${PORT_ENV}=9879)`
      );
      check('race: both launchers exit 0', false, 'blocked: port is busy');
      check('race: stderr reports reuse or another launcher', false, 'blocked: port is busy');
      check('race: stdout stays clean (no reuse notice)', false, 'blocked: port is busy');
      check('race: exactly one gateway process served the port', false, 'blocked: port is busy');
      return;
    }
    check(`race: port ${port} is free before start`, true);

    noteSnapshot();
    polling = true;
    timer = setInterval(() => {
      if (polling) noteSnapshot();
    }, RACE_POLL_MS);

    const [first, second] = await Promise.all([runLauncher(port), runLauncher(port)]);

    polling = false;
    clearInterval(timer);
    timer = null;
    await delay(150);
    noteSnapshot();

    const results = [first, second];
    const exitDetail = results
      .map((result, index) =>
        result.timedOut
          ? `#${index + 1} timed out`
          : result.spawnError
            ? `#${index + 1} spawn error: ${result.spawnError}`
            : `#${index + 1} exit ${result.code}`
      )
      .join(', ');
    check(
      'race: both launchers exit 0',
      results.every((result) => !result.timedOut && !result.spawnError && result.code === 0),
      exitDetail
    );

    const matchedLines = results
      .flatMap((result) => result.stderr.split(/\r?\n/))
      .filter((line) => RACE_MARKER.test(line));
    check(
      'race: stderr reports reuse or another launcher',
      matchedLines.length > 0,
      matchedLines[0] ?? 'no reuse notice on either stderr'
    );

    const dirtyStdout = results
      .flatMap((result) => result.stdout.split(/\r?\n/))
      .filter((line) => RACE_MARKER.test(line));
    check(
      'race: stdout stays clean (no reuse notice)',
      dirtyStdout.length === 0,
      dirtyStdout[0] ?? 'no reuse notice on stdout'
    );

    const identity = await Promise.all(
      [...racePids].map(async (pid) => ({ pid, command: await commands.get(pid) }))
    );
    const described = identity
      .map(({ pid, command }) =>
        command && isGatewayCommandLine(command)
          ? `${pid} (gateway/server.mjs)`
          : command
            ? `${pid} (${command.slice(0, 80)})`
            : `${pid} (command line unavailable)`
      )
      .join(', ');
    check(
      'race: exactly one gateway process served the port',
      pollError === null && racePids.size === 1 && maxConcurrent === 1,
      pollError ??
        `${racePids.size} gateway pid(s), max concurrent listeners ${maxConcurrent}` +
          (described ? `: ${described}` : '')
    );
  } finally {
    polling = false;
    if (timer) clearInterval(timer);
    stopRaceGateways();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const known = new Set(['--help', '-h', '--race']);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length > 0) {
    console.error(`Unknown argument(s): ${unknown.join(', ')}`);
    usage();
    return 1;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    usage();
    return 0;
  }

  for (const [label, file] of [
    ['gateway', GATEWAY],
    ['launcher', LAUNCHER]
  ]) {
    if (!fs.existsSync(file)) {
      console.error(`FAIL ${label} not found: ${path.relative(ROOT, file)}`);
      return 1;
    }
  }

  const rawPort = process.env[PORT_ENV];
  const port = rawPort === undefined || rawPort === '' ? DEFAULT_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`FAIL invalid ${PORT_ENV}=${JSON.stringify(rawPort)}; expected a port 1..65535`);
    return 1;
  }

  const race = argv.includes('--race');
  console.log(`lv24 launcher gateway-reuse smoke (${race ? 'race' : 'default'})`);
  console.log(`repo: ${ROOT}`);
  console.log(`port: ${port}`);
  if (!race) console.log(`gateway log: ${path.relative(ROOT, LOG)}`);
  console.log('');

  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  try {
    if (race) await runRace(port, check);
    else await runDefault(port, check);
  } catch (error) {
    console.error(`FAIL unexpected error: ${error.message}`);
    return 1;
  }

  const passed = checks.filter(Boolean).length;
  const failed = checks.length - passed;
  console.log('');
  if (failed === 0) {
    console.log(`result: PASS (${passed}/${checks.length} checks)`);
    return 0;
  }
  console.log(`result: FAIL (${passed} passed, ${failed} failed)`);
  return 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = await main();
}
