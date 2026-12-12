import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export const CLI_SUBCOMMANDS = new Set(['mcp', 'extensions', 'skills', 'hooks', 'gemma', 'models']);
const PROBE_TIMEOUT_MS = 1000;

/** Extract launcher-only flags (--session <id> / --session=<id>) before forwarding to Gemini CLI. */
export function parseLauncherArgs(rawArgs = [], envSession = '', envDevice = '') {
  const forward = [];
  let sessionId = String(envSession ?? '').trim() || null;
  let rdcDevice = String(envDevice ?? '').trim() || null;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--') {
      forward.push(...rawArgs.slice(i));
      break;
    }
    if (arg === '--session') {
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        return { error: 'Missing value for --session (example: lv24-gemini --session my-task)' };
      }
      sessionId = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith('--session=')) {
      const val = arg.slice('--session='.length).trim();
      if (!val) return { error: 'Empty value for --session=' };
      sessionId = val;
      continue;
    }
    if (arg === '--device') {
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        return { error: 'Missing value for --device (example: lv24-gemini --device Home)' };
      }
      rdcDevice = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith('--device=')) {
      const val = arg.slice('--device='.length).trim();
      if (!val) return { error: 'Empty value for --device=' };
      rdcDevice = val;
      continue;
    }
    forward.push(arg);
  }
  return { sessionId, rdcDevice, forward, error: null };
}

/** Build GEMINI_CLI_CUSTOM_HEADERS preserving user headers and setting session + optional RDC device. */
export function buildCustomHeaders(existing, sessionId, rdcDevice = null) {
  const drop = new Set(['x-lv24-session', 'x-lv24-rdc-device']);
  const kept = String(existing ?? '')
    .split(/,\s*(?=[A-Za-z0-9-]+:)/)
    .map((value) => value.trim())
    .filter(Boolean)
    .filter((header) => !drop.has(header.split(':')[0].trim().toLowerCase()));
  const out = [...kept, `X-LV24-Session: ${sessionId}`];
  const device = String(rdcDevice ?? '').trim();
  if (device) out.push(`X-LV24-Rdc-Device: ${device}`);
  return out.join(', ');
}

/** Inject default autonomous approval mode unless explicitly overridden or running meta/subcommands. */
export function buildCliArgs(rawArgs = [], approvalModeEnv = 'yolo') {
  const mode = String(approvalModeEnv ?? 'yolo').trim();
  if (!mode || mode === 'off' || mode === 'none') return rawArgs;
  const firstPositional = rawArgs.find((arg) => !arg.startsWith('-'));
  const hasApprovalFlag = rawArgs.some(
    (arg) => arg === '--approval-mode' || arg.startsWith('--approval-mode=') || arg === '--yolo' || arg === '-y'
  );
  const isMetaOrSubcommand =
    rawArgs.some((arg) => arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h') ||
    (firstPositional && CLI_SUBCOMMANDS.has(firstPositional));
  if (hasApprovalFlag || isMetaOrSubcommand) return rawArgs;
  return ['--approval-mode', mode, ...rawArgs];
}

/** Read last N non-empty lines from a log file safely. */
export function tailFileLines(filePath, count = 40) {
  const limit = Number.isInteger(count) && count > 0 ? count : 40;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-limit);
  } catch {
    return [];
  }
}

export async function fetchJsonWithTimeout(url, timeoutMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data = await res.json().catch(() => null);
    return { ok: true, status: res.status, data };
  } catch (error) {
    return { ok: false, status: 0, error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

function localUrl(port, pathname) {
  return `http://127.0.0.1:${port}${pathname}`;
}

function stopExactPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return res.status === 0;
  }
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetchJsonWithTimeout(localUrl(port, '/health'), 1000);
    if (res.ok && res.data?.service === 'lv24-gemini-gateway') return res.data;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function waitForClosed(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetchJsonWithTimeout(localUrl(port, '/health'), 500);
    if (!res.ok && res.status === 0) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

/** Inspect configured MCP servers from settings.json without leaking secrets/tokens. */
export function inspectMcpServers(geminiDir) {
  const settingsFile = path.join(geminiDir, 'settings.json');
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  } catch {
    return [];
  }
  const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {};
  const tokenFile = path.join(geminiDir, 'mcp-oauth-tokens.json');
  const authedServers = new Set();
  try {
    const rawTokens = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
    if (Array.isArray(rawTokens)) {
      for (const entry of rawTokens) {
        if (typeof entry?.serverName === 'string') authedServers.add(entry.serverName);
      }
    }
  } catch {}
  return Object.entries(servers).map(([name, cfg]) => {
    const toolCount = Array.isArray(cfg?.includeTools) ? cfg.includeTools.length : 0;
    if (cfg?.url || cfg?.httpUrl) {
      return {
        name,
        transport: cfg.type || 'http',
        ok: true,
        oauth: Boolean(cfg.oauth?.enabled),
        authenticated: authedServers.has(name),
        tools: toolCount
      };
    }
    const cmd = String(cfg?.command ?? '');
    const firstArg = Array.isArray(cfg?.args) ? String(cfg.args[0] ?? '') : '';
    const cmdIsPath = /[\\/]/.test(cmd);
    const argIsPath = /^[A-Za-z]:[\\/]|^\//.test(firstArg);
    const cmdOk = !cmdIsPath || fs.existsSync(cmd);
    const argOk = !argIsPath || fs.existsSync(firstArg);
    return {
      name,
      transport: 'stdio',
      ok: Boolean(cmd) && cmdOk && argOk,
      missing: !cmdOk ? cmd : !argOk ? firstArg : null,
      tools: toolCount
    };
  });
}

/** Strictly validate TCP port env value (integer 1..65535), falling back safely. */
export function resolveCdpPort(raw = process.env.LV24_GEMINI_CDP_PORT, fallback = 9666) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(String(raw).trim());
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

export async function runDoctorCommand({ root, cliPath, geminiDir, logPath, port, probeGateway, args = [] }) {
  const jsonMode = args.includes('--json');
  const cdpPort = resolveCdpPort(process.env.LV24_GEMINI_CDP_PORT, 9666);
  const [probe, health, cdp] = await Promise.all([
    probeGateway(port),
    fetchJsonWithTimeout(localUrl(port, '/health'), 1000),
    fetchJsonWithTimeout(localUrl(cdpPort, '/json/version'), 1000)
  ]);
  const bundleExists = fs.existsSync(cliPath);
  const policyExists = fs.existsSync(path.join(geminiDir, 'policies', 'lv24-autonomous.toml'));
  const settingsFile = path.join(geminiDir, 'settings.json');
  const settingsExists = fs.existsSync(settingsFile);
  let rdcConfigured = false;
  if (settingsExists) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      rdcConfigured = Boolean(parsed?.mcpServers?.['lv24-rdc']?.url);
    } catch {}
  }
  const rdcDevice = String(process.env.LV24_RDC_DEVICE ?? '').trim() || null;
  const mcpServers = inspectMcpServers(geminiDir);
  const report = {
    ok: bundleExists && policyExists && settingsExists && probe.state !== 'foreign' && probe.state !== 'unresponsive',
    repo: root,
    port,
    cliBundle: bundleExists,
    profileSynced: settingsExists && policyExists,
    autonomousPolicy: policyExists,
    rdcFallback: {
      configured: rdcConfigured,
      device: rdcDevice
    },
    mcpServers,
    gateway: {
      state: probe.state,
      servedModel: health.data?.servedModel ?? probe.servedModel ?? null,
      pid: health.data?.pid ?? null,
      uptimeSec: health.data?.uptimeSec ?? null,
      cdpConnected: health.data?.cdpConnected ?? null,
      tabs: health.data?.tabs ?? null,
      queueDepth: health.data?.queueDepth ?? null,
      activeRequests: health.data?.activeRequests ?? (health.data?.activeRequest ? [health.data.activeRequest] : []),
      chatCount: health.data?.chatCount ?? null,
      requestsTotal: health.data?.requestsTotal ?? null
    },
    chromeCdp: {
      port: cdpPort,
      reachable: Boolean(cdp.ok && cdp.data?.Browser),
      browser: cdp.data?.Browser ?? null
    },
    logPath
  };
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`lv24-gemini doctor (port ${port})`);
    console.log(`  cli bundle:   ${bundleExists ? 'OK' : 'MISSING'}`);
    console.log(`  profile sync: ${report.profileSynced ? 'OK (autonomous policy active)' : 'MISSING'}`);
    const gw = report.gateway;
    const tabsText = gw.tabs ? ` tabs=${gw.tabs.active}/${gw.tabs.max}` : '';
    console.log(
      `  gateway:      ${gw.state}${gw.pid ? ` pid=${gw.pid} model=${gw.servedModel}${tabsText} uptime=${gw.uptimeSec}s chats=${gw.chatCount} queue=${gw.queueDepth}` : ''}`
    );
    console.log(`  chrome cdp:   ${report.chromeCdp.reachable ? `OK (${report.chromeCdp.browser})` : `OFFLINE (port ${cdpPort})`}`);
    const mcpSummary = mcpServers.map((m) => `${m.name}:${m.ok ? 'ok' : 'MISSING'}`).join(', ');
    console.log(`  mcp servers:  ${mcpSummary || 'none'}`);
    console.log(`  lv24-rdc:     ${rdcConfigured ? `configured${rdcDevice ? ` (device=${rdcDevice})` : ''} (/mcp auth lv24-rdc)` : 'NOT CONFIGURED'}`);
    console.log(`  gateway log:  ${logPath}`);
  }
  return report.ok ? 0 : 1;
}

export async function runGatewayCommand({ root, gatewayPath, logPath, port, probeGateway, args = [] }) {
  const action = (args[0] || 'status').toLowerCase();
  const jsonMode = args.includes('--json');

  if (action === 'logs') {
    const idx = args.findIndex((a) => a === '--lines' || a === '-n');
    const linesCount = idx >= 0 ? Number(args[idx + 1]) : 40;
    const lines = tailFileLines(logPath, Number.isInteger(linesCount) && linesCount > 0 ? linesCount : 40);
    if (jsonMode) console.log(JSON.stringify({ logPath, lines }, null, 2));
    else console.log(lines.length ? lines.join('\n') : `(no log entries in ${logPath})`);
    return 0;
  }

  const probe = await probeGateway(port);
  const health = await fetchJsonWithTimeout(localUrl(port, '/health'), 1000);
  const pid = health.data?.service === 'lv24-gemini-gateway' ? health.data.pid : null;

  if (action === 'status') {
    const status = { state: probe.state, port, ...(health.data ?? { servedModel: probe.servedModel }) };
    if (jsonMode) console.log(JSON.stringify(status, null, 2));
    else if (probe.state === 'ours') {
      const tabsText = status.tabs ? ` tabs=${status.tabs.active}/${status.tabs.max}` : '';
      console.log(
        `gateway: running on http://127.0.0.1:${port}` +
          (pid
            ? ` pid=${pid} model=${status.servedModel}${tabsText} cdp=${status.cdpConnected} chats=${status.chatCount} queue=${status.queueDepth} uptime=${status.uptimeSec}s`
            : ' (older build without /health)')
      );
    } else {
      console.log(`gateway: ${probe.state} (port ${port})`);
    }
    return probe.state === 'ours' ? 0 : 1;
  }

  const spawnDetachedGateway = async () => {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const outFd = fs.openSync(logPath, 'a');
    const child = spawn(process.execPath, [gatewayPath], {
      cwd: root,
      env: { ...process.env, LV24_GATEWAY_PORT: String(port) },
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, outFd]
    });
    child.unref();
    fs.closeSync(outFd);
    return waitForHealth(port);
  };

  if (action === 'start') {
    if (probe.state === 'foreign') {
      console.error(`Port ${port} is held by a non-LV24 service.`);
      return 1;
    }
    if (probe.state === 'ours') {
      const status = { state: 'ours', port, ...(health.data ?? { servedModel: probe.servedModel }) };
      if (jsonMode) console.log(JSON.stringify(status, null, 2));
      else console.log(`Gateway already running on ${localUrl(port, '')}${pid ? ` pid=${pid}` : ''}`);
      return 0;
    }
    const live = await spawnDetachedGateway();
    if (!live) {
      console.error(`Gateway failed to become healthy on port ${port}; see ${logPath}`);
      return 1;
    }
    if (jsonMode) console.log(JSON.stringify(live, null, 2));
    else console.log(`Started gateway pid=${live.pid} on ${localUrl(port, '')} model=${live.servedModel}`);
    return 0;
  }

  if (action === 'stop' || action === 'restart') {
    if (probe.state === 'foreign') {
      console.error(`Port ${port} is held by a non-LV24 service; refusing to stop it.`);
      return 1;
    }
    if (probe.state === 'unresponsive') {
      console.error(`Gateway on port ${port} is unresponsive and still holds the port; inspect or stop its PID manually.`);
      return 1;
    }
    let stoppedPid = null;
    if (probe.state === 'ours') {
      if (!pid) {
        console.error(`Running gateway on port ${port} does not expose /health PID; stop it manually once.`);
        return 1;
      }
      stopExactPid(pid);
      const closed = await waitForClosed(port);
      if (!closed) {
        console.error(`Gateway pid=${pid} did not release port ${port} in time.`);
        return 1;
      }
      stoppedPid = pid;
      if (!jsonMode) console.log(`Stopped gateway pid=${pid} on port ${port}`);
    } else if (action === 'stop') {
      if (jsonMode) console.log(JSON.stringify({ ok: true, stopped: false, state: probe.state, port }, null, 2));
      else console.log(`Gateway is not running on port ${port} (${probe.state}).`);
      return 0;
    }
    if (action === 'stop') {
      if (jsonMode) console.log(JSON.stringify({ ok: true, stopped: true, stoppedPid, port }, null, 2));
      return 0;
    }
    const live = await spawnDetachedGateway();
    if (!live) {
      console.error(`Gateway failed to become healthy on port ${port}; see ${logPath}`);
      return 1;
    }
    if (jsonMode) console.log(JSON.stringify({ ...live, ...(stoppedPid ? { stoppedPid } : {}) }, null, 2));
    else console.log(`Started gateway pid=${live.pid} on ${localUrl(port, '')} model=${live.servedModel}`);
    return 0;
  }

  console.error(`Unknown gateway subcommand "${action}". Use: start | status | stop | restart | logs`);
  return 1;
}

async function requestJson(url, method = 'GET', timeoutMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, signal: controller.signal });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runSessionsCommand({ root, port, probeGateway, args = [] }) {
  const jsonMode = args.includes('--json');
  const pos = args.filter((a) => !a.startsWith('-'));
  const action = (pos[0] || 'list').toLowerCase();
  const target = pos[1] || null;
  if (action !== 'list' && action !== 'delete' && action !== 'clear') {
    console.error(`Unknown sessions subcommand "${action}". Use: list | delete <id> | clear`);
    return 1;
  }
  if (action === 'delete' && !target) {
    console.error('Usage: lv24-gemini sessions delete <sessionId>');
    return 1;
  }
  const probe = await probeGateway(port);
  if (probe.state === 'ours') {
    const q = action === 'delete' ? `?session=${encodeURIComponent(target)}` : '';
    const res = await requestJson(localUrl(port, `/sessions${q}`), action === 'list' ? 'GET' : 'DELETE');
    if (!res.ok) {
      console.error(`Gateway /sessions failed (HTTP ${res.status}).`);
      return 1;
    }
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, source: 'gateway', ...res.data }, null, 2));
      return 0;
    }
    if (action === 'list') {
      const list = Array.isArray(res.data?.sessions) ? res.data.sessions : [];
      if (!list.length) console.log('No active sessions in gateway.');
      else list.forEach((x) => console.log(`${x.sessionId}  [${x.agent}]  key=${x.keyHash}  turns=${x.userQueries}  ${x.url ?? '-'}`));
    } else {
      console.log(`Removed ${res.data.removed} session(s); ${res.data.remaining} remaining.`);
    }
    return 0;
  }
  const storeFile = path.join(root, '.gagent', 'chat-store.json');
  let entries = [];
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    if (Array.isArray(raw?.entries)) entries = raw.entries;
  } catch {}
  if (action === 'list') {
    const sessions = entries.map(([k, e]) => {
      const i = String(k).indexOf('|');
      return {
        sessionId: i >= 0 ? String(k).slice(0, i) : String(k),
        agent: i >= 0 && String(k).slice(i + 1) === 'main' ? 'main' : 'subagent',
        url: e?.url ?? null,
        userQueries: Number(e?.userQueries) || 1
      };
    });
    if (jsonMode) console.log(JSON.stringify({ ok: true, source: 'disk', sessions }, null, 2));
    else if (!sessions.length) console.log('No stored sessions (gateway offline).');
    else sessions.forEach((x) => console.log(`${x.sessionId}  [${x.agent}]  turns=${x.userQueries}  ${x.url ?? '-'}`));
    return 0;
  }
  const kept = action === 'clear' ? [] : entries.filter(([k]) => String(k).split('|')[0] !== target);
  const removed = entries.length - kept.length;
  fs.mkdirSync(path.dirname(storeFile), { recursive: true });
  const tmpFile = `${storeFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify({ version: 1, entries: kept }), 'utf8');
    fs.renameSync(tmpFile, storeFile);
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch {}
    console.error(`Failed to update session store: ${err.message}`);
    return 1;
  }
  if (jsonMode) console.log(JSON.stringify({ ok: true, source: 'disk', removed, remaining: kept.length }, null, 2));
  else console.log(`Removed ${removed} session(s) from disk; ${kept.length} remaining.`);
  return 0;
}

/** Resolve active profile directory from LV24_GEMINI_PROFILE (lv24 | default | custom path). */
export function resolveProfileDir(root, rawProfile = process.env.LV24_GEMINI_PROFILE) {
  const name = String(rawProfile ?? '').trim();
  if (!name || name === 'lv24') return path.join(root, 'profiles', 'lv24', '.gemini');
  const named = path.join(root, 'profiles', name, '.gemini');
  if (fs.existsSync(named)) return named;
  return path.resolve(name);
}

/** Sync a managed profile subdirectory and prune stale files removed from source. */
export function syncManagedDir(source, destination) {
  if (!fs.existsSync(source)) return { copied: 0, pruned: 0 };
  fs.mkdirSync(destination, { recursive: true });
  const sourceEntries = new Set(fs.readdirSync(source));
  let pruned = 0;
  for (const existing of fs.readdirSync(destination)) {
    if (!sourceEntries.has(existing)) {
      fs.rmSync(path.join(destination, existing), { recursive: true, force: true });
      pruned += 1;
    }
  }
  fs.cpSync(source, destination, { recursive: true, force: true });
  return { copied: sourceEntries.size, pruned };
}

export function printLauncherHelp() {
  console.log([
    'LV24 Gemini CLI launcher commands:',
    '  lv24-gemini [cli-args...]            Start autonomous CLI (default --approval-mode yolo, model lv24-neon)',
    '  lv24-gemini --session <id> [...]     Resume/bind a named web-chat session across restarts',
    '  lv24-gemini --device <name> [...]    Pin preferred lv24-RDC fallback device (e.g. Home, Job)',
    '  lv24-gemini doctor [--json]          Check bundle, profile, MCP servers, gateway and Chrome CDP',
    '  lv24-gemini gateway <cmd> [--json]   Manage background gateway: start | status | stop | restart | logs [-n N]',
    '  lv24-gemini sessions <cmd> [--json]  Manage persisted chats: list | delete <id> | clear',
    '  lv24-gemini autopilot [cmd|opts]     Autonomous loop (--tasks/--prompt) or background: start | status | logs | stop',
    '  lv24-gemini help                     Show this LV24 launcher summary (use --help for Gemini CLI flags)'
  ].join('\n'));
}
