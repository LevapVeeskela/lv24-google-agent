#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildCliArgs,
  buildCustomHeaders,
  parseLauncherArgs,
  printLauncherHelp,
  resolveProfileDir,
  runDoctorCommand,
  syncManagedDir,
  runGatewayCommand,
  runSessionsCommand
} from './lv24-gemini-ops.mjs';
import { runAutopilotCommand } from './lv24-gemini-autopilot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'gemini-cli', 'bundle', 'gemini.js');
const GATEWAY = path.join(ROOT, 'gateway', 'server.mjs');
const PORT_ENV = process.env.LV24_GATEWAY_PORT?.trim();
const PORT = PORT_ENV ? Number(PORT_ENV) : 9778;
const HOME = path.join(ROOT, '.gagent', 'gemini-cli-home');
const LOG = path.join(ROOT, '.gagent', 'gemini-gateway.log');

const rawArgv = process.argv.slice(2);
const LAUNCHER_COMMANDS = new Set(['doctor', 'gateway', 'sessions', 'autopilot', 'help']);
const launcherCommand = LAUNCHER_COMMANDS.has(rawArgv[0]) ? rawArgv[0] : null;
const parsedArgs = launcherCommand
  ? { sessionId: null, rdcDevice: null, forward: rawArgv, error: null }
  : parseLauncherArgs(rawArgv, process.env.LV24_GEMINI_SESSION || '', process.env.LV24_RDC_DEVICE || '');
if (parsedArgs.error) {
  console.error(parsedArgs.error);
  process.exit(1);
}

// One launcher process = one logical session (or named --session <id> to resume
// an existing web chat stored on disk by the gateway).
const sessionId = parsedArgs.sessionId || randomUUID();
const customHeaders = buildCustomHeaders(process.env.GEMINI_CLI_CUSTOM_HEADERS || '', sessionId, parsedArgs.rdcDevice);

// stdout is the stream-json bridge channel: diagnostics go to stderr only.
if (process.env.LV24_GEMINI_DEBUG === '1') {
  console.error(`session=${sessionId}`);
  console.error(`headers=${customHeaders}`);
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(
    `Invalid LV24_GATEWAY_PORT="${process.env.LV24_GATEWAY_PORT}"; expected an integer 1..65535.`
  );
  process.exit(1);
}

if (!fs.existsSync(CLI)) {
  console.error('Gemini CLI bundle not found.');
  console.error('Run: npm run gemini-cli:init && npm run gemini-cli:install && npm run gemini-cli:build');
  process.exit(1);
}

const PROFILE = resolveProfileDir(ROOT, process.env.LV24_GEMINI_PROFILE);
const GEMINI_DIR = path.join(HOME, '.gemini');
const GATEWAY_AUTH = { security: { auth: { selectedType: 'gateway', useExternal: true } } };

fs.mkdirSync(GEMINI_DIR, { recursive: true });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// `override` wins; scalars and arrays replace, plain objects merge recursively.
function mergeSettings(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] =
      key in result && isPlainObject(result[key]) && isPlainObject(value)
        ? mergeSettings(result[key], value)
        : value;
  }
  return result;
}

function copyFileIfExists(source, destination) {
  if (!fs.existsSync(source)) return;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}

function copyDirIfExists(source, destination) {
  if (!fs.existsSync(source)) return;
  fs.cpSync(source, destination, { recursive: true, force: true });
}

// Additive, idempotent sync of the repository profile into the isolated HOME.
// Existing settings win, so gateway auth and local tweaks are never replaced;
// the profile only contributes its own keys (mcpServers, context, agents).
function syncProfile() {
  const settingsFile = path.join(GEMINI_DIR, 'settings.json');
  const current = readJson(settingsFile);
  const profile = readJson(path.join(PROFILE, 'settings.json')) || {};
  const withAuth = mergeSettings(GATEWAY_AUTH, isPlainObject(current) ? current : {});
  const merged = mergeSettings(profile, withAuth);
  // Profile-owned keys: MCP servers, MCP headless auto-allow, modelConfigs and
  // autonomous folder-trust/yolo settings always stay in sync with the repo
  // profile, while gateway auth and user-persisted model.name stay preserved.
  if (isPlainObject(profile.mcpServers)) merged.mcpServers = profile.mcpServers;
  if (isPlainObject(profile.mcp)) merged.mcp = profile.mcp;
  if (isPlainObject(profile.modelConfigs)) merged.modelConfigs = profile.modelConfigs;
  if (isPlainObject(profile.security)) {
    merged.security = mergeSettings(isPlainObject(merged.security) ? merged.security : {}, profile.security);
  }
  const next = `${JSON.stringify(merged, null, 2)}\n`;
  let previous = '';
  try {
    previous = fs.readFileSync(settingsFile, 'utf8');
  } catch {}
  if (next !== previous) fs.writeFileSync(settingsFile, next);

  copyFileIfExists(path.join(PROFILE, 'AGENTS.md'), path.join(GEMINI_DIR, 'AGENTS.md'));
  // Older launchers copied the 77 KB workspace policy here; the profile now
  // carries a compact digest, so remove the stale copy instead of leaving it
  // next to AGENTS.md where it can confuse the context loader.
  const staleWorkspacePolicy = path.join(GEMINI_DIR, 'AGENTS.workspace.md');
  if (fs.existsSync(staleWorkspacePolicy)) fs.rmSync(staleWorkspacePolicy, { force: true });
  syncManagedDir(path.join(PROFILE, 'agents'), path.join(GEMINI_DIR, 'agents'));
  syncManagedDir(path.join(PROFILE, 'commands'), path.join(GEMINI_DIR, 'commands'));
  syncManagedDir(path.join(PROFILE, 'policies'), path.join(GEMINI_DIR, 'policies'));
}

syncProfile();
fs.mkdirSync(path.dirname(LOG), { recursive: true });

if (process.env.LV24_GEMINI_SYNC_ONLY === '1') {
  console.log(`Profile synced: ${GEMINI_DIR}`);
  process.exit(0);
}

let portWaitTimer = null;
function waitForPort(port, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      portWaitTimer = null;
      if (shuttingDown) return;
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.destroy();
        resolve();
      });
      socket.on('error', () => {
        socket.destroy();
        if (shuttingDown) return;
        if (Date.now() - started > timeoutMs) reject(new Error(`Gateway did not start on port ${port}`));
        else portWaitTimer = setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

function isPortOpen(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(timeoutMs);
    socket.on('error', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

// A second CLI (TUI, headless run or the Desktop Commander bridge) must reuse
// the running gateway instead of spawning a second one that cannot bind the
// port. A raw TCP accept is not proof of identity: probe the gateway's own
// /v1beta/models route and require the LV24 display name it advertises.
const GATEWAY_DISPLAY_NAME = 'LV24 Gemini Web';
const PROBE_TIMEOUT_MS = 1000;

async function probeGateway(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1beta/models`, {
      signal: controller.signal
    });
    if (!response.ok) return { state: 'foreign', models: [], servedModel: null };
    const payload = await response.json().catch(() => null);
    const models = Array.isArray(payload?.models) ? payload.models : [];
    const servedModel = typeof payload?.servedModel === 'string' ? payload.servedModel : null;
    const ours = models.some((model) => model?.displayName === GATEWAY_DISPLAY_NAME);
    return { state: ours ? 'ours' : 'foreign', models, servedModel };
  } catch (error) {
    // A listener that accepts TCP but never answers still holds the port: an
    // aborted probe means an unresponsive gateway, not a foreign service.
    if (error?.name === 'AbortError' && (await isPortOpen(port))) {
      return { state: 'unresponsive', models: [], servedModel: null };
    }
    return { state: 'closed', models: [], servedModel: null };
  } finally {
    clearTimeout(timer);
  }
}

if (launcherCommand === 'doctor') {
  const code = await runDoctorCommand({
    root: ROOT,
    cliPath: CLI,
    geminiDir: GEMINI_DIR,
    logPath: LOG,
    port: PORT,
    probeGateway,
    args: rawArgv.slice(1)
  });
  process.exit(code);
}

if (launcherCommand === 'gateway') {
  const code = await runGatewayCommand({
    root: ROOT,
    gatewayPath: GATEWAY,
    logPath: LOG,
    port: PORT,
    probeGateway,
    args: rawArgv.slice(1)
  });
  process.exit(code);
}

if (launcherCommand === 'help') {
  printLauncherHelp();
  process.exit(0);
}

if (launcherCommand === 'sessions') {
  const code = await runSessionsCommand({
    root: ROOT,
    port: PORT,
    probeGateway,
    args: rawArgv.slice(1)
  });
  process.exit(code);
}

if (launcherCommand === 'autopilot') {
  const code = await runAutopilotCommand({
    root: ROOT,
    launcherPath: fileURLToPath(import.meta.url),
    args: rawArgv.slice(1)
  });
  process.exit(code);
}

const probe = await probeGateway(PORT);
let gateway = null;
let logStream = null;

if (probe.state === 'foreign') {
  console.error(`port ${PORT} is held by a non-LV24 service`);
  process.exit(1);
}

if (probe.state === 'unresponsive') {
  console.error(`gateway on port ${PORT} is unresponsive; check .gagent/gemini-gateway.log`);
  process.exit(1);
}

if (probe.state === 'ours') {
  // stdout is the `-p --output-format stream-json` bridge channel, so this
  // notice must go to stderr and never into the JSON stream.
  console.error(`Reusing gateway on http://127.0.0.1:${PORT}`);
  const requestedModel = process.env.LV24_GATEWAY_MODEL;
  // Older gateways omit servedModel; their advertised catalogue is static, so a
  // mismatch there would be a false alarm — skip the check instead.
  if (requestedModel && probe.servedModel) {
    const reported = [
      probe.servedModel,
      ...probe.models
        .flatMap((model) => [model?.name, model?.displayName])
        .filter((value) => typeof value === 'string' && value)
    ];
    const matches = reported.some(
      (value) => value === requestedModel || value === `models/${requestedModel}`
    );
    if (!matches) {
      console.error(
        `Warning: LV24_GATEWAY_MODEL=${requestedModel} but the running gateway serves ` +
          `${probe.servedModel}; it may serve a different model.`
      );
    }
  }
} else {
  logStream = fs.createWriteStream(LOG, { flags: 'a' });
  gateway = spawn(process.execPath, [GATEWAY], {
    cwd: ROOT,
    env: {
      ...process.env,
      LV24_GATEWAY_PORT: String(PORT)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  gateway.stdout.pipe(logStream, { end: false });
  gateway.stderr.pipe(logStream, { end: false });
  gateway.on('error', (error) => {
    console.error(`Gateway failed: ${error.message}`);
    process.exitCode = 1;
  });
}

function terminateChildTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { child.kill('SIGTERM'); } catch {}
}

let cli = null;
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (portWaitTimer) { clearTimeout(portWaitTimer); portWaitTimer = null; }
  terminateChildTree(cli);
  terminateChildTree(gateway);
  try { logStream?.end(); } catch {}
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.exit(code);
}

process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));
if (gateway) {
  // TOCTOU: two launchers can both see the port closed and both spawn a
  // gateway. The loser dies on EADDRINUSE while the winner serves the port, so
  // probe again: when another launcher's gateway owns the port, let the CLI
  // run against it instead of shutting down.
  gateway.on('exit', async (code) => {
    if (shuttingDown) return;
    const owner = (await probeGateway(PORT)).state;
    if (shuttingDown) return;
    if (owner === 'ours') {
      console.error(`Port ${PORT} is served by another launcher's gateway; reusing it.`);
      gateway = null;
      return;
    }
    console.error(`Gateway exited with code ${code}; see ${LOG}`);
    await shutdown(code ?? 1);
  });
}

try {
  await waitForPort(PORT);
} catch (error) {
  console.error(error.message);
  console.error(`See ${LOG}`);
  await shutdown(1);
}

const cliArgs = buildCliArgs(parsedArgs.forward, process.env.LV24_GEMINI_APPROVAL_MODE ?? 'yolo');
if (parsedArgs.sessionId) {
  console.error(`Session: ${sessionId}`);
}
if (parsedArgs.rdcDevice) {
  console.error(`RDC device: ${parsedArgs.rdcDevice}`);
}

cli = spawn(process.execPath, [CLI, ...cliArgs], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    ...(parsedArgs.rdcDevice ? { LV24_RDC_DEVICE: parsedArgs.rdcDevice } : {}),
    GEMINI_CLI_HOME: HOME,
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${PORT}`,
    GEMINI_API_KEY: 'dummy',
    GEMINI_CLI_AUTH_OVERRIDE: 'gateway',
    GEMINI_CLI_CUSTOM_HEADERS: customHeaders
  },
  stdio: 'inherit'
});

cli.on('exit', (code, signal) => {
  if (signal) shutdown(1);
  else shutdown(code ?? 0);
});
cli.on('error', (error) => {
  console.error(`Could not start Gemini CLI: ${error.message}`);
  shutdown(1);
});
