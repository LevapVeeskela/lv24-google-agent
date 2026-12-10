#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'gemini-cli', 'bundle', 'gemini.js');
const GATEWAY = path.join(ROOT, 'gateway', 'server.mjs');
const PORT = Number(process.env.LV24_GATEWAY_PORT || 9778);
const HOME = path.join(ROOT, '.gagent', 'gemini-cli-home');
const LOG = path.join(ROOT, '.gagent', 'gemini-gateway.log');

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

const logStream = fs.createWriteStream(LOG, { flags: 'a' });
const gateway = spawn(process.execPath, [GATEWAY], {
  cwd: ROOT,
  env: {
    ...process.env,
    LV24_GATEWAY_PORT: String(PORT),
    LV24_GATEWAY_MODEL: process.env.LV24_GATEWAY_MODEL || 'neon'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});
gateway.stdout.pipe(logStream, { end: false });
gateway.stderr.pipe(logStream, { end: false });
gateway.on('error', (error) => {
  console.error(`Gateway failed: ${error.message}`);
  process.exitCode = 1;
});

let cli = null;
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { if (cli) cli.kill(); } catch {}
  try { gateway.kill(); } catch {}
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.exit(code);
}

process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));
gateway.on('exit', (code) => {
  if (!shuttingDown) {
    console.error(`Gateway exited with code ${code}; see ${LOG}`);
    shutdown(code ?? 1);
  }
});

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
    GEMINI_CLI_AUTH_OVERRIDE: 'gateway'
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
