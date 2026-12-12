import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export const AUTOPILOT_DEFAULTS = Object.freeze({
  maxRuns: 5,
  hardMaxRuns: 50,
  intervalSec: 0,
  timeoutSec: 300,
  maxErrors: 2,
  stopMarker: 'AUTOPILOT_DONE',
  continuePrompt: 'продолжай'
});

/** Parse duration strings like "3600", "30s", "15m", "1h" into integer seconds. */
export function parseDurationSec(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return null;
  const match = /^(\d+)(s|m|h)?$/.exec(text);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 0) return null;
  const unit = match[2] || 's';
  if (unit === 'h') return amount * 3600;
  if (unit === 'm') return amount * 60;
  return amount;
}

const VALUE_FLAGS = new Set([
  '--tasks', '--prompt', '-p', '--continue-prompt', '--session',
  '--model', '--device', '--approval-mode', '--interval',
  '--max-runs', '--max-errors', '--timeout', '--stop-marker', '--report'
]);

const STRING_MAP = {
  '--tasks': 'tasksFile',
  '--prompt': 'prompt',
  '-p': 'prompt',
  '--continue-prompt': 'continuePrompt',
  '--session': 'session',
  '--model': 'model',
  '--device': 'device',
  '--approval-mode': 'approvalMode',
  '--stop-marker': 'stopMarker',
  '--report': 'reportFile'
};

/** Parse `lv24-gemini autopilot` flags with strict validation. */
export function parseAutopilotArgs(rawArgs = []) {
  const opts = {
    tasksFile: null, prompt: null, continuePrompt: AUTOPILOT_DEFAULTS.continuePrompt,
    session: null, model: null, device: null, approvalMode: null,
    intervalSec: AUTOPILOT_DEFAULTS.intervalSec, maxRuns: null,
    maxErrors: AUTOPILOT_DEFAULTS.maxErrors, timeoutSec: AUTOPILOT_DEFAULTS.timeoutSec,
    stopMarker: AUTOPILOT_DEFAULTS.stopMarker, reportFile: null,
    dryRun: false, json: false, help: false
  };
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (!VALUE_FLAGS.has(flag)) return { error: `Unknown autopilot option "${arg}".` };
    const val = eq >= 0 ? arg.slice(eq + 1).trim() : rawArgs[++i];
    if (!val) return { error: `Missing value for ${flag}` };
    if (STRING_MAP[flag]) { opts[STRING_MAP[flag]] = val.trim(); continue; }
    if (flag === '--interval') {
      const sec = parseDurationSec(val);
      if (sec === null) return { error: `Invalid --interval "${val}"` };
      opts.intervalSec = sec;
    } else if (flag === '--timeout') {
      const sec = parseDurationSec(val);
      if (sec === null || sec < 10 || sec > 3600) return { error: `Invalid --timeout "${val}" (10s..1h)` };
      opts.timeoutSec = sec;
    } else if (flag === '--max-runs') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > AUTOPILOT_DEFAULTS.hardMaxRuns) {
        return { error: `Invalid --max-runs "${val}" (1..${AUTOPILOT_DEFAULTS.hardMaxRuns})` };
      }
      opts.maxRuns = n;
    } else if (flag === '--max-errors') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 10) return { error: `Invalid --max-errors "${val}" (1..10)` };
      opts.maxErrors = n;
    }
  }
  if (!opts.help && !opts.tasksFile && !opts.prompt) {
    return { error: 'Provide either --tasks <checklist.md> or --prompt "<task>".' };
  }
  if (opts.tasksFile && opts.prompt) return { error: 'Use either --tasks or --prompt, not both.' };
  return { opts, error: null };
}

/** Parse Markdown checklist lines (- [ ] task / - [x] task). */
export function parseTaskChecklist(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*[-*]\s+\[)([ xX])(\]\s+)(.+)$/.exec(lines[i]);
    if (!match) continue;
    const text = match[4].trim();
    if (!text) continue;
    items.push({ index: items.length, lineIndex: i, checked: match[2].toLowerCase() === 'x', text });
  }
  return items;
}

/** Flip one unchecked task line to [x], verifying expectedText if provided to guard against line drift. */
export function markTaskCompleted(markdown, lineIndex, expectedText = null) {
  const eol = String(markdown).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(markdown).split(/\r?\n/);
  const uncheckedRe = /^(\s*[-*]\s+\[) (\]\s+)(.+)$/;
  let targetIndex = -1;
  if (lineIndex >= 0 && lineIndex < lines.length) {
    const m = uncheckedRe.exec(lines[lineIndex]);
    if (m && (!expectedText || m[3].trim() === expectedText.trim())) targetIndex = lineIndex;
  }
  if (targetIndex === -1 && expectedText) {
    const needle = expectedText.trim();
    targetIndex = lines.findIndex((line) => {
      const m = uncheckedRe.exec(line);
      return Boolean(m && m[3].trim() === needle);
    });
  }
  if (targetIndex === -1) return markdown;
  lines[targetIndex] = lines[targetIndex].replace(/^(\s*[-*]\s+\[) (\]\s+)/, '$1x$2');
  return lines.join(eol);
}

const CIRCUIT_BREAKER_PATTERNS = [
  { reason: 'bot-check', re: /unusual traffic|captcha|\bsorry\b.*google|bot check/i },
  { reason: 'login-required', re: /signed-in google account|login-required|accept.*consent/i },
  { reason: 'background-tab', re: /still in the background|background-tab|visibilityState is not "visible"/i }
];

/** Pick the most informative error line instead of a trailing stack frame. */
export function extractErrorSnippet(assistantText = '', stderr = '', maxLen = 240) {
  const text = String(assistantText ?? '').trim();
  if (text) return text.slice(-maxLen);
  const lines = String(stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const isStackFrame = (line) => /^at\s+/.test(line) || /^file:\/\/\//.test(line);
  const meaningful = lines.find(
    (line) => !isStackFrame(line) && /(?:gateway error:|ApiError:|Error:|"message":|background-tab|CAPTCHA|timed out|EADDRINUSE)/i.test(line)
  );
  if (meaningful) return meaningful.slice(0, maxLen);
  const nonStack = [...lines].reverse().find((line) => !isStackFrame(line));
  return (nonStack || lines[lines.length - 1]).slice(0, maxLen);
}

/** Detect Google bot-check / CAPTCHA / login wall so overnight loops stop immediately. */
export function detectCircuitBreaker(text = '', stderr = '', { exitCode = null } = {}) {
  // Never false-positive on exitCode === 0 when assistant prose merely discusses CAPTCHA/bot check.
  const source = exitCode === 0 ? String(stderr ?? '') : `${text}\n${stderr}`;
  for (const item of CIRCUIT_BREAKER_PATTERNS) {
    if (item.re.test(source)) return item.reason;
  }
  return null;
}

/** Extract assistant text and tool-call stats from stream-json NDJSON stdout. */
export function extractAssistantTextFromStream(stdout) {
  let text = '';
  let toolCalls = 0;
  let toolErrors = 0;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
      text += ev.content;
    } else if (ev?.type === 'tool_use') {
      toolCalls += 1;
    } else if (ev?.type === 'tool_result' && ev.status === 'error') {
      toolErrors += 1;
    }
  }
  return { text: text.trim(), toolCalls, toolErrors };
}

/** Render a concise Markdown report for morning review. */
export function buildAutopilotReport(summary) {
  const lines = [
    `# LV24 Autopilot Report — ${summary.session}`,
    '',
    `- **Status:** ${summary.status} (${summary.stopReason})`,
    `- **Mode:** ${summary.mode}`,
    `- **Started:** ${summary.startedAt}`,
    `- **Finished:** ${summary.finishedAt}`,
    `- **Runs:** ${summary.runs.length} (ok: ${summary.runs.filter((r) => r.ok).length}, failed: ${summary.runs.filter((r) => !r.ok).length})`,
    ''
  ];
  if (summary.runs.length) {
    lines.push('| # | Status | Duration | Tools | Task / Prompt | Output snippet |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const run of summary.runs) {
      const clean = (v, n) => String(v ?? '').replace(/[\r\n|]+/g, ' ').trim().slice(0, n);
      lines.push(
        `| ${run.step} | ${run.ok ? 'PASS' : `FAIL (${run.exitCode})`} | ${Math.round(run.durationMs / 1000)}s | ${run.toolCalls} | ${clean(run.label, 60)} | ${clean(run.snippet, 90)} |`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function printAutopilotHelp() {
  console.log([
    'Usage:',
    '  lv24-gemini autopilot --tasks <checklist.md> [options]',
    '  lv24-gemini autopilot --prompt "<initial task>" [--continue-prompt "продолжай"] [options]',
    '  lv24-gemini autopilot start <--tasks file.md | --prompt "..."> [options]',
    '  lv24-gemini autopilot status [--json]',
    '  lv24-gemini autopilot logs [-n 40] [--json]',
    '  lv24-gemini autopilot stop [--json]',
    '',
    'Options:',
    '  --session <id>          Named session for chat continuity (default: autopilot-<ts>)',
    '  --model <name>          Model override (e.g. lv24-neon, lv24-hydrogen)',
    '  --device <name>         Pin preferred lv24-RDC fallback device (Home, Job)',
    '  --approval-mode <mode>  yolo (default), auto_edit, plan, default',
    '  --interval <dur>        Wait between runs: seconds or 30s / 15m / 1h (default: 0)',
    '  --max-runs <1..50>      Maximum iterations (default: 5 for prompt, task count for tasks)',
    '  --max-errors <1..10>    Stop after N consecutive failures (default: 2)',
    '  --timeout <10s..1h>     Per-run timeout (default: 300s)',
    '  --stop-marker <text>    Stop when reply contains marker (default: AUTOPILOT_DONE)',
    '  --report <file>         Write Markdown report (default: .gagent/autopilot-<session>.md)',
    '  --dry-run               Validate plan and print tasks without contacting Gemini',
    '  --json                  Emit structured JSON summary to stdout'
  ].join('\n'));
}

function stopTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { child.kill('SIGTERM'); } catch {}
}

function defaultRunStep({ launcherPath, cwd, cliArgs, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [launcherPath, ...cliArgs], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const maxBytes = 4 * 1024 * 1024;
    const timer = setTimeout(() => { timedOut = true; stopTree(child); }, timeoutMs);
    const tailDrop = 512 * 1024;
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
      if (stdout.length > maxBytes) stdout = stdout.slice(-(maxBytes - tailDrop));
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
      if (stderr.length > maxBytes) stderr = stderr.slice(-(maxBytes - tailDrop));
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, timedOut: false, durationMs: Date.now() - started, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), timedOut, durationMs: Date.now() - started, stdout, stderr });
    });
  });
}

function buildStepArgs(opts, session, prompt) {
  const args = ['--session', session];
  if (opts.device) args.push('--device', opts.device);
  if (opts.model) args.push('--model', opts.model);
  if (opts.approvalMode) args.push('--approval-mode', opts.approvalMode);
  args.push('-p', prompt, '--output-format', 'stream-json');
  return args;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeReportAtomically(filePath, content) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch (err) {
    try { fs.unlinkSync(`${filePath}.${process.pid}.tmp`); } catch {}
    console.error(`[autopilot] failed to write report ${filePath}: ${err.message}`);
    return false;
  }
}

function loadPendingTasks(cwd, tasksFile) {
  const tasksPath = path.resolve(cwd, tasksFile);
  if (!fs.existsSync(tasksPath)) return { error: `Tasks file not found: ${tasksPath}` };
  const items = parseTaskChecklist(fs.readFileSync(tasksPath, 'utf8'));
  return { tasksPath, pendingTasks: items.filter((item) => !item.checked), error: null };
}

function printDryRunPlan(plan, jsonMode) {
  if (jsonMode) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  console.log(`Autopilot dry-run (${plan.mode}): session=${plan.session} runs=${plan.totalRuns} interval=${plan.intervalSec}s timeout=${plan.timeoutSec}s`);
  console.log(`Report: ${plan.reportFile}`);
  if (plan.mode === 'tasks') {
    plan.tasks.forEach((text, i) => console.log(`  ${i + 1}. ${text}`));
  } else {
    console.log(`  1. ${plan.prompt}`);
    if (plan.totalRuns > 1) console.log(`  2..${plan.totalRuns}. ${plan.continuePrompt} (stop on "${plan.stopMarker}")`);
  }
}

async function executeAutopilotSteps({ opts, mode, session, tasksPath, pendingTasks, totalRuns, reportFile, launcherPath, cwd, runStep, sleep }) {
  const summary = {
    ok: true, status: 'running', stopReason: 'in-progress', mode, session,
    reportFile, startedAt: new Date().toISOString(), finishedAt: null, runs: []
  };
  let consecutiveErrors = 0;

  for (let step = 1; step <= totalRuns; step += 1) {
    const taskItem = mode === 'tasks' ? pendingTasks[step - 1] : null;
    const prompt = mode === 'tasks'
      ? `Execute checklist task ${step}/${totalRuns}: ${taskItem.text}`
      : (step === 1 ? opts.prompt : opts.continuePrompt);
    const label = mode === 'tasks' ? taskItem.text : (step === 1 ? opts.prompt : opts.continuePrompt);
    const cliArgs = buildStepArgs(opts, session, prompt);

    console.error(`[autopilot ${step}/${totalRuns}] session=${session} -> ${label.slice(0, 80)}`);
    const res = await runStep({ launcherPath, cwd, cliArgs, timeoutMs: opts.timeoutSec * 1000 });
    const out = extractAssistantTextFromStream(res.stdout);
    const breaker = detectCircuitBreaker(out.text, res.stderr, { exitCode: res.exitCode });
    const ok = res.exitCode === 0 && !res.timedOut && !breaker;

    console.error(`[autopilot ${step}/${totalRuns}] exit=${res.exitCode} ok=${ok} tools=${out.toolCalls} duration=${Math.round(res.durationMs / 1000)}s`);
    summary.runs.push({
      step, ok, exitCode: res.exitCode, timedOut: Boolean(res.timedOut),
      durationMs: res.durationMs, toolCalls: out.toolCalls, toolErrors: out.toolErrors,
      label, snippet: extractErrorSnippet(out.text, res.stderr, 240)
    });

    if (breaker) {
      summary.ok = false; summary.status = 'stopped'; summary.stopReason = `circuit-breaker:${breaker}`;
      summary.finishedAt = new Date().toISOString();
      writeReportAtomically(reportFile, buildAutopilotReport(summary));
      break;
    }

    if (ok) {
      consecutiveErrors = 0;
      if (mode === 'tasks' && tasksPath) {
        try {
          const fresh = fs.readFileSync(tasksPath, 'utf8');
          const updated = markTaskCompleted(fresh, taskItem.lineIndex, taskItem.text);
          if (updated !== fresh) fs.writeFileSync(tasksPath, updated, 'utf8');
        } catch {}
      }
      if (opts.stopMarker && out.text.includes(opts.stopMarker)) {
        summary.status = 'completed'; summary.stopReason = `stop-marker:${opts.stopMarker}`;
        summary.finishedAt = new Date().toISOString();
        writeReportAtomically(reportFile, buildAutopilotReport(summary));
        break;
      }
    } else if (++consecutiveErrors >= opts.maxErrors) {
      summary.ok = false; summary.status = 'failed'; summary.stopReason = `max-errors:${consecutiveErrors}`;
      summary.finishedAt = new Date().toISOString();
      writeReportAtomically(reportFile, buildAutopilotReport(summary));
      break;
    }

    summary.finishedAt = new Date().toISOString();
    writeReportAtomically(reportFile, buildAutopilotReport(summary));
    if (step < totalRuns && opts.intervalSec > 0) {
      console.error(`[autopilot] sleeping ${opts.intervalSec}s before step ${step + 1}/${totalRuns}...`);
      await sleep(opts.intervalSec * 1000);
    }
  }

  if (summary.status === 'running') {
    const failed = summary.runs.filter((r) => !r.ok).length;
    summary.ok = failed === 0;
    summary.status = failed === 0 ? 'completed' : 'completed-with-errors';
    summary.stopReason = mode === 'tasks' ? 'tasks-finished' : 'max-runs-reached';
    summary.finishedAt = new Date().toISOString();
    writeReportAtomically(reportFile, buildAutopilotReport(summary));
  }
  return summary;
}


function stateFilePath(root) {
  return path.join(root, '.gagent', 'autopilot-state.json');
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

export function readAutopilotState(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(root), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

export function writeAutopilotState(root, state) {
  return writeReportAtomically(stateFilePath(root), JSON.stringify(state, null, 2) + '\n');
}

function tailLines(filePath, count = 40) {
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-Math.max(1, count));
  } catch { return []; }
}

async function startBackgroundAutopilot({ root, launcherPath, cwd, rest, json }) {
  const fwd = rest.filter((a) => a !== '--json');
  const parsed = parseAutopilotArgs(fwd);
  if (parsed.error) { console.error(parsed.error); return 1; }
  if (parsed.opts.help) { printAutopilotHelp(); return 0; }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const session = parsed.opts.session || `autopilot-${stamp}`;
  const reportFile = path.resolve(cwd, parsed.opts.reportFile || path.join(root, '.gagent', `autopilot-${session}.md`));
  const logFile = path.join(root, '.gagent', `autopilot-${session}.log`);
  const cArgs = ['autopilot', ...fwd];
  if (!parsed.opts.session) cArgs.push('--session', session);
  if (!parsed.opts.reportFile) cArgs.push('--report', reportFile);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [launcherPath, ...cArgs], {
    cwd, env: process.env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd]
  });
  child.unref(); fs.closeSync(fd);
  const st = { pid: child.pid, session, mode: parsed.opts.tasksFile ? 'tasks' : 'prompt', reportFile, logFile, startedAt: new Date().toISOString() };
  writeAutopilotState(root, st);
  if (json) console.log(JSON.stringify({ ok: true, running: true, ...st }, null, 2));
  else console.log(`Started autopilot pid=${child.pid} session=${session}\n  log: ${logFile}\n  report: ${reportFile}`);
  return 0;
}

async function runAutopilotSubcommand({ action, root, launcherPath, cwd, rest }) {
  const json = rest.includes('--json');
  if (action === 'start') return startBackgroundAutopilot({ root, launcherPath, cwd, rest, json });
  const st = readAutopilotState(root);
  if (!st) {
    if (json) console.log(JSON.stringify({ ok: true, running: false, state: null }, null, 2));
    else console.log('No autopilot background run recorded.');
    return 0;
  }
  if (action === 'logs') {
    const idx = rest.findIndex((a) => a === '-n' || a === '--lines');
    const n = idx >= 0 ? Number(rest[idx + 1]) : 40;
    const lines = tailLines(st.logFile, Number.isInteger(n) && n > 0 ? n : 40);
    if (json) console.log(JSON.stringify({ ok: true, logFile: st.logFile, lines }, null, 2));
    else console.log(lines.length ? lines.join('\n') : `(no log entries in ${st.logFile})`);
    return 0;
  }
  const running = isPidAlive(st.pid);
  if (action === 'status') {
    let reportStatus = null;
    try {
      const m = /\*\*Status:\*\*\s*(.+)/.exec(fs.readFileSync(st.reportFile, 'utf8'));
      if (m) reportStatus = m[1].trim();
    } catch {}
    if (json) console.log(JSON.stringify({ ok: true, running, reportStatus, ...st }, null, 2));
    else console.log(`autopilot: ${running ? 'running' : 'stopped'} pid=${st.pid} session=${st.session}${reportStatus ? ` status=${reportStatus}` : ''}\n  report: ${st.reportFile}`);
    return 0;
  }
  if (running) stopTree({ pid: st.pid });
  writeAutopilotState(root, { ...st, stoppedAt: new Date().toISOString() });
  if (json) console.log(JSON.stringify({ ok: true, stopped: running, pid: st.pid, session: st.session }, null, 2));
  else console.log(running ? `Stopped autopilot pid=${st.pid} (${st.session}).` : `Autopilot pid=${st.pid} was already stopped.`);
  return 0;
}

export async function runAutopilotCommand({
  root,
  launcherPath,
  args = [],
  cwd = process.cwd(),
  runStep = defaultRunStep,
  sleep = defaultSleep
} = {}) {
  const sub = String(args[0] ?? '').toLowerCase();
  if (sub === 'start' || sub === 'status' || sub === 'logs' || sub === 'stop') {
    return runAutopilotSubcommand({ action: sub, root, launcherPath, cwd, rest: args.slice(1) });
  }
  const parsed = parseAutopilotArgs(args);
  if (parsed.error) { console.error(parsed.error); return 1; }
  const { opts } = parsed;
  if (opts.help) { printAutopilotHelp(); return 0; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const session = opts.session || `autopilot-${stamp}`;
  const reportFile = path.resolve(cwd, opts.reportFile || path.join(root, '.gagent', `autopilot-${session}.md`));
  const mode = opts.tasksFile ? 'tasks' : 'prompt';

  let tasksPath = null;
  let pendingTasks = [];
  if (mode === 'tasks') {
    const loaded = loadPendingTasks(cwd, opts.tasksFile);
    if (loaded.error) { console.error(loaded.error); return 1; }
    tasksPath = loaded.tasksPath;
    pendingTasks = loaded.pendingTasks;
    if (!pendingTasks.length) {
      const done = { ok: true, status: 'completed', stopReason: 'all-tasks-already-checked', mode, session, reportFile, runs: [] };
      if (opts.json) console.log(JSON.stringify(done, null, 2));
      else console.log(`Autopilot: all tasks in ${tasksPath} are already checked.`);
      return 0;
    }
  }

  const totalRuns = mode === 'tasks'
    ? Math.min(pendingTasks.length, opts.maxRuns ?? AUTOPILOT_DEFAULTS.hardMaxRuns)
    : (opts.maxRuns ?? AUTOPILOT_DEFAULTS.maxRuns);

  if (opts.dryRun) {
    printDryRunPlan({
      ok: true, dryRun: true, mode, session, reportFile, totalRuns,
      intervalSec: opts.intervalSec, timeoutSec: opts.timeoutSec,
      maxErrors: opts.maxErrors, stopMarker: opts.stopMarker,
      ...(mode === 'tasks'
        ? { tasksFile: tasksPath, tasks: pendingTasks.slice(0, totalRuns).map((t) => t.text) }
        : { prompt: opts.prompt, continuePrompt: opts.continuePrompt })
    }, opts.json);
    return 0;
  }

  const summary = await executeAutopilotSteps({
    opts, mode, session, tasksPath, pendingTasks, totalRuns, reportFile, launcherPath, cwd, runStep, sleep
  });
  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  else console.log(`Autopilot ${summary.status} (${summary.stopReason}); report: ${reportFile}`);
  return summary.ok ? 0 : 1;
}
