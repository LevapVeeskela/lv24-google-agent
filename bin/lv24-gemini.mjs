#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'gemini-cli', 'bundle', 'gemini.js');
const GATEWAY = path.join(ROOT, 'gateway', 'server.mjs');
const PORT_ENV = process.env.LV24_GATEWAY_PORT?.trim();
const PORT = PORT_ENV ? Number(PORT_ENV) : 9778;
const HOME = path.join(ROOT, '.gagent', 'gemini-cli-home');
const LOG = path.join(ROOT, '.gagent', 'gemini-gateway.log');

// One launcher process = one logical session. The header is the only
// conversation handle when the gateway is shared, so keep the user's own
// headers and append ours instead of replacing them.
const sessionId = randomUUID();
const sessionHeader = `X-LV24-Session: ${sessionId}`;
const customHeaders = [
  ...(process.env.GEMINI_CLI_CUSTOM_HEADERS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    // Exactly one session header per process: drop stale values from the
    // inherited env, keep every other user-supplied header.
    .filter((header) => header.split(':')[0].trim().toLowerCase() !== 'x-lv24-session'),
  sessionHeader
].join(', ');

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
  console.error('Run: npm run gemini-cli:install && npm run gemini-cli:build');
  process.exit(1);
}

const PROFILE = path.join(ROOT, 'profiles', 'lv24', '.gemini');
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
  // MCP servers are profile-owned: a server removed from the canonical profile
  // must also disappear from the synced HOME, not linger as a stale entry.
  if (isPlainObject(profile.mcpServers)) merged.mcpServers = profile.mcpServers;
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
  copyDirIfExists(path.join(PROFILE, 'agents'), path.join(GEMINI_DIR, 'agents'));
  copyDirIfExists(path.join(PROFILE, 'commands'), path.join(GEMINI_DIR, 'commands'));
}

syncProfile();
fs.mkdirSync(path.dirname(LOG), { recursive: true });

if (process.env.LV24_GEMINI_SYNC_ONLY === '1') {
  console.log(`Profile synced: ${GEMINI_DIR}`);
  process.exit(0);
}

function waitForPort(port, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.destroy();
        resolve();
      });
      socket.on('error', () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) reject(new Error(`Gateway did not start on port ${port}`));
        else setTimeout(attempt, 300);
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

let cli = null;
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { if (cli) cli.kill(); } catch {}
  try { if (gateway) gateway.kill(); } catch {}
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

cli = spawn(process.execPath, [CLI, ...process.argv.slice(2)], {
  cwd: process.cwd(),
  env: {
    ...process.env,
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
