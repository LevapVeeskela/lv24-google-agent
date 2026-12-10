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

fs.mkdirSync(path.join(HOME, '.gemini'), { recursive: true });
const settingsFile = path.join(HOME, '.gemini', 'settings.json');
if (!fs.existsSync(settingsFile)) {
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ security: { auth: { selectedType: 'gateway', useExternal: true } } }, null, 2)
  );
}
fs.mkdirSync(path.dirname(LOG), { recursive: true });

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
