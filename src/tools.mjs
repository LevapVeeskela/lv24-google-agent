import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/**
 * Local tool executors for the agent loop.
 *
 * Security model (read this before loosening anything):
 * - `read_file`, `write_file` and `list_dir` are confined to a workspace jail:
 *   the `cwd` passed to `executeTool`/`runAgent`. Paths are resolved against
 *   `cwd`; `..` escapes, absolute paths outside `cwd` and symlink/junction
 *   targets outside `cwd` are rejected with `code: "WORKSPACE_ESCAPE"`.
 * - `shell` is NOT a security sandbox. With `yes` it runs arbitrary PowerShell
 *   with the rights of the current user. The `allowDestructive` denylist is a
 *   guardrail against obviously catastrophic commands, not a boundary: a
 *   determined model can still do damage with allowed commands.
 * - `shell` and `write_file` require `yes`; `open_url` requires `yes` too
 *   unless the operator passes `allowOpen: true`. File tools stay read-only.
 * - `read_file` refuses files larger than 2 MiB (`FILE_TOO_LARGE`) instead of
 *   loading them into memory.
 * - `open_url` is spawned without a shell (Windows: `rundll32.exe
 *   url.dll,FileProtocolHandler`), only `http(s)` URLs without embedded
 *   credentials are accepted.
 * - Tool output is redacted for common secret shapes before it goes back to the
 *   model. Redaction is best effort: do not feed real secrets to the loop.
 * - `shell`/`write_file`/`open_url` attempts are appended to a local JSONL audit
 *   log (default `.gagent/audit.log` under `cwd`, disabled with
 *   `auditLog: false`). `write_file` content is never written to the log, only
 *   its byte count.
 */

export const TOOL_NAMES = ['shell', 'read_file', 'write_file', 'list_dir', 'open_url'];
export const MAX_TOOL_OUTPUT = 8000;
export const MAX_READ_BYTES = 2 * 1024 * 1024;
export const MIN_SHELL_TIMEOUT_MS = 1000;
export const DEFAULT_SHELL_TIMEOUT_MS = 30000;
export const MAX_SHELL_TIMEOUT_MS = 120000;
export const DEFAULT_AUDIT_RELATIVE_PATH = path.join('.gagent', 'audit.log');

const TOOL_SCHEMAS = {
  shell: {
    fields: {
      command: { type: 'string', required: true, nonEmpty: true },
      timeoutMs: { type: 'number' }
    }
  },
  read_file: {
    fields: {
      path: { type: 'string', required: true, nonEmpty: true }
    }
  },
  write_file: {
    fields: {
      path: { type: 'string', required: true, nonEmpty: true },
      content: { type: 'string', required: true }
    }
  },
  list_dir: {
    fields: {
      path: { type: 'string', nonEmpty: true }
    }
  },
  open_url: {
    fields: {
      url: { type: 'string', required: true, nonEmpty: true }
    }
  }
};

/**
 * Conservative denylist for obviously destructive shell commands. It is a
 * guardrail, not a sandbox: `allowDestructive: true` bypasses it, and commands
 * outside this list are not judged. Keep entries narrow and well-reasoned.
 */
const DESTRUCTIVE_COMMANDS = [
  { id: 'format-volume', reason: 'formats a disk or volume', pattern: /\b(?:format(?:\.com)?\s+[a-z]:|format-volume\b)/i },
  { id: 'diskpart', reason: 'partitions or wipes disks', pattern: /\bdiskpart(?:\.exe)?\b/i },
  { id: 'disk-admin', reason: 'clears or reinitializes a disk', pattern: /\b(?:clear-disk|initialize-disk|remove-partition)\b/i },
  { id: 'remove-recursive', reason: 'recursively removes files', pattern: /\b(?:remove-item|rm|ri|rd|rmdir|del|erase)\b[^\n]*\s-(?:recurse|rf|r)\b/i },
  { id: 'rd-s', reason: 'recursively removes a directory tree', pattern: /\b(?:rd|rmdir)\s+\/s\b/i },
  { id: 'del-recursive', reason: 'recursively deletes files', pattern: /\b(?:del|erase)\b[^\n]*\/s\b/i },
  { id: 'shutdown', reason: 'powers off or reboots the machine', pattern: /\b(?:shutdown(?:\.exe)?|stop-computer|restart-computer)\b/i },
  { id: 'reg-delete', reason: 'deletes registry keys', pattern: /\breg(?:\.exe)?\s+delete\b/i },
  { id: 'bcdedit', reason: 'edits the boot configuration', pattern: /\bbcdedit(?:\.exe)?\b/i },
  { id: 'bootrec', reason: 'rewrites boot records', pattern: /\bbootrec(?:\.exe)?\b/i },
  { id: 'backup-delete', reason: 'deletes shadow copies or backups', pattern: /\b(?:vssadmin(?:\.exe)?\s+delete|wbadmin(?:\.exe)?\s+delete)\b/i },
  { id: 'cipher-wipe', reason: 'wipes free space on a volume', pattern: /\bcipher(?:\.exe)?\s+\/w\b/i },
  { id: 'mirror-delete', reason: 'mirrors a tree and deletes destination extras', pattern: /\brobocopy\b[^\n]*\/mir\b/i },
  { id: 'git-clean', reason: 'force-deletes untracked files', pattern: /\bgit\s+clean\b[^\n]*-[a-z]*f/i },
  { id: 'mkfs', reason: 'creates a filesystem and destroys data', pattern: /\bmkfs(?:\.\w+)?\b/i },
  { id: 'wipefs', reason: 'erases filesystem signatures', pattern: /\bwipefs\b/i },
  { id: 'dd-write', reason: 'writes raw data to a device', pattern: /\bdd\s+if=/i }
];

const COOKIE_NAME_RE = /^(?:SID|HSID|SSID|LSID|OSID|APISID|SAPISID|SIDCC|NID|AEC|DV|SEARCH_SAMESITE|__Secure-[A-Za-z0-9-]+)$/;

function toolError(message, code) {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}

function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return `string (${JSON.stringify(value.slice(0, 40))})`;
  return typeof value;
}

/**
 * Validate `call.args` against the per-tool schema. Returns an error message or
 * `null`. Unknown fields are rejected so the model gets a clear correction
 * instead of silently ignored arguments.
 */
export function validateToolArgs(tool, rawArgs) {
  const schema = TOOL_SCHEMAS[tool];
  if (!schema) return `Unknown tool: ${tool}`;
  const args = rawArgs ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    return `"args" must be a JSON object for ${tool}, got ${describeValue(args)}`;
  }
  const allowed = Object.keys(schema.fields);
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      return `unknown field "${key}" for ${tool} (allowed: ${allowed.join(', ')})`;
    }
  }
  for (const [name, spec] of Object.entries(schema.fields)) {
    const value = args[name];
    if (value === undefined) {
      if (spec.required) return `"${name}" is required for ${tool} (${spec.type})`;
      continue;
    }
    if (value === null) {
      return `"${name}" must be ${spec.type}, got null`;
    }
    if (spec.type === 'string') {
      if (typeof value !== 'string') {
        return `"${name}" must be a string for ${tool}, got ${describeValue(value)}`;
      }
      if (value.includes('\0')) return `"${name}" must not contain NUL bytes`;
      if (spec.nonEmpty && !value.trim()) return `"${name}" must not be empty for ${tool}`;
      continue;
    }
    if (spec.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `"${name}" must be a number for ${tool}, got ${describeValue(value)}`;
      }
      if (spec.integer && !Number.isInteger(value)) {
        return `"${name}" must be an integer for ${tool}`;
      }
      if (spec.min !== undefined && value < spec.min) {
        return `"${name}" must be >= ${spec.min} for ${tool}`;
      }
      if (spec.max !== undefined && value > spec.max) {
        return `"${name}" must be <= ${spec.max} for ${tool}`;
      }
    }
  }
  return null;
}

function isInsideWorkspace(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function readRealPath(target) {
  return fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

/**
 * Resolve the real path of `target`, following symlinks/junctions in the
 * longest existing prefix and appending the non-existing tail. Dangling
 * symlinks are followed too, so `write_file` cannot create files outside the
 * jail through a broken link.
 */
function realpathOfNearest(target) {
  const tail = [];
  let current = target;
  for (let attempts = 0; attempts < 256; attempts += 1) {
    try {
      const real = readRealPath(current);
      return tail.length ? path.join(real, ...tail.slice().reverse()) : real;
    } catch {
      let entry = null;
      try {
        entry = fs.lstatSync(current);
      } catch {
        // Not present: walk up and remember the component.
      }
      if (entry && entry.isSymbolicLink()) {
        const link = fs.readlinkSync(current);
        current = path.resolve(path.dirname(current), link);
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return target;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return target;
}

function workspaceRoot(cwd) {
  const absolute = path.resolve(cwd);
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch {
    throw toolError(`Workspace directory does not exist: ${absolute}`, 'INVALID_CWD');
  }
  if (!stat.isDirectory()) throw toolError(`Workspace path is not a directory: ${absolute}`, 'INVALID_CWD');
  return realpathOfNearest(absolute);
}

function hasWindowsAmbiguousSegment(absolute) {
  return absolute.split(/[\\/]+/).some((segment) => segment.length > 1 && /[ .]$/.test(segment));
}

/**
 * Resolve `target` against `cwd` and enforce the workspace jail. Returns the
 * real (symlink-free) path; throws `WORKSPACE_ESCAPE` otherwise.
 */
export function resolveWorkspacePath(target, { cwd = process.cwd() } = {}) {
  const root = workspaceRoot(cwd);
  const absolute = path.resolve(cwd, String(target ?? ''));
  if (process.platform === 'win32' && hasWindowsAmbiguousSegment(absolute)) {
    throw toolError(`Path has a Windows-ambiguous segment (trailing dot or space): ${target}`, 'WORKSPACE_ESCAPE');
  }
  const resolved = realpathOfNearest(absolute);
  if (!isInsideWorkspace(root, resolved)) {
    throw toolError(`Path escapes the workspace jail: ${target}`, 'WORKSPACE_ESCAPE');
  }
  return resolved;
}

/**
 * Best-effort redaction of common secret shapes. Keeps the surrounding text
 * (key names, prefixes) and replaces values with `[REDACTED]`.
 */
export function redactSecrets(input) {
  let text = String(input ?? '');
  if (!text) return text;

  text = text.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    '[REDACTED:private-key]'
  );
  text = text.replace(/\b(authorization\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
  text = text.replace(/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
  text = text.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, '[REDACTED:jwt]');
  text = text.replace(
    /([?&](?:token|access_token|id_token|api_key|apikey|password|secret|sig|signature)=)[^&\s#]*/gi,
    '$1[REDACTED]'
  );
  text = text.replace(
    /("(?:token|access_token|refresh_token|id_token|password|passwd|secret|api[_-]?key|client[_-]?secret|session[_-]?id)"\s*:\s*)"[^"]*"/gi,
    '$1"[REDACTED]"'
  );
  text = text.replace(/\{[^{}]*\}/g, (object) => {
    if (!/"value"\s*:/.test(object)) return object;
    const name = object.match(/"(?:name|key)"\s*:\s*"([^"]+)"/);
    if (!name || !COOKIE_NAME_RE.test(name[1])) return object;
    return object.replace(/("value"\s*:\s*)"[^"]*"/, '$1"[REDACTED]"');
  });
  text = text.replace(
    /\b(token|password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?id)\b(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/gi,
    '$1$2[REDACTED]'
  );
  text = text.replace(
    /\b(SID|HSID|SSID|LSID|OSID|APISID|SAPISID|SIDCC|NID|AEC|DV|SEARCH_SAMESITE|__Secure-[A-Za-z0-9-]+)\s*=\s*[^\s;,"']{4,}/g,
    '$1=[REDACTED]'
  );
  text = text.replace(/\b[0-9a-fA-F]{32,}\b/g, '[REDACTED:hex]');
  text = text.replace(
    /\b(?=[A-Za-z0-9+/]{40,})(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])[A-Za-z0-9+/]{40,}={0,2}/g,
    '[REDACTED:b64]'
  );
  return text;
}

export function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item);
    return out;
  }
  return value;
}

/**
 * Find the first destructive denylist match for a shell command.
 * Returns `{ id, reason }` or `null`.
 */
export function findDestructiveCommand(command) {
  const text = String(command ?? '');
  if (!text.trim()) return null;
  for (const entry of DESTRUCTIVE_COMMANDS) {
    if (entry.pattern.test(text)) return { id: entry.id, reason: entry.reason };
  }
  return null;
}

function truncate(value, limit = MAX_TOOL_OUTPUT) {
  const text = String(value ?? '');
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

const MAX_CAPTURE_CHARS = MAX_TOOL_OUTPUT * 2;

/** Clamp a model-provided timeout to a safe range. */
export function clampTimeout(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms)) return DEFAULT_SHELL_TIMEOUT_MS;
  return Math.min(MAX_SHELL_TIMEOUT_MS, Math.max(MIN_SHELL_TIMEOUT_MS, Math.round(ms)));
}

/** Kill a child process and its descendants by exact PID (no wildcards). */
function killProcessTree(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000
      });
    } catch {
      // Fall back to the direct child below.
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
}

function runProcess(command, args, { cwd = process.cwd(), timeoutMs = DEFAULT_SHELL_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let stdoutTotal = 0;
    let stderrTotal = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...result,
        stdout,
        stderr,
        stdoutTruncated: stdoutTotal > stdout.length,
        stderrTruncated: stderrTotal > stderr.length
      });
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdoutTotal += text.length;
      if (stdout.length < MAX_CAPTURE_CHARS) {
        stdout += text.slice(0, MAX_CAPTURE_CHARS - stdout.length);
      }
      // Keep draining after the cap instead of killing the process.
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrTotal += text.length;
      if (stderr.length < MAX_CAPTURE_CHARS) {
        stderr += text.slice(0, MAX_CAPTURE_CHARS - stderr.length);
      }
    });
    child.on('error', (error) => finish({ code: null, error: error.message }));
    child.on('close', (code) => finish({ code }));
  });
}

export async function runShell(command, { cwd = process.cwd(), timeoutMs = DEFAULT_SHELL_TIMEOUT_MS } = {}) {
  if (!command || !command.trim()) return { error: 'Empty command' };
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? process.env.PWSH_PATH || 'pwsh' : '/bin/sh';
  const args = isWindows ? ['-NoProfile', '-Command', command] : ['-lc', command];
  const result = await runProcess(shell, args, { cwd, timeoutMs: clampTimeout(timeoutMs) });
  const stdout = truncate(result.stdout);
  const stderr = truncate(result.stderr);
  const stdoutTruncated = Boolean(result.stdoutTruncated || stdout.truncated);
  const stderrTruncated = Boolean(result.stderrTruncated || stderr.truncated);
  const outputLimit = Boolean(result.stdoutTruncated || result.stderrTruncated);
  return {
    ok: result.code === 0,
    code: result.code,
    timedOut: result.timedOut ?? false,
    stdout: stdout.text,
    stderr: stderr.text,
    ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(stderrTruncated ? { stderrTruncated: true } : {}),
    ...(outputLimit
      ? { outputLimit: true, hint: 'Output exceeded the capture limit; narrow the command or write the output to a file.' }
      : {}),
    ...(result.error ? { error: result.error } : {})
  };
}

export function readFile(filePath, { limit = MAX_TOOL_OUTPUT, cwd = process.cwd(), maxBytes = MAX_READ_BYTES } = {}) {
  const absolute = resolveWorkspacePath(filePath, { cwd });
  const stat = fs.statSync(absolute);
  if (!stat.isFile()) throw toolError(`Not a regular file: ${filePath}`, 'NOT_A_FILE');
  if (stat.size > maxBytes) {
    throw toolError(`File is too large to read (${stat.size} bytes; limit ${maxBytes})`, 'FILE_TOO_LARGE');
  }
  const data = fs.readFileSync(absolute, 'utf8');
  const truncated = data.length > limit;
  return { path: absolute, bytes: Buffer.byteLength(data), text: truncated ? data.slice(0, limit) : data, truncated };
}

export function writeFile(filePath, content, { cwd = process.cwd() } = {}) {
  const absolute = resolveWorkspacePath(filePath, { cwd });
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, String(content ?? ''), 'utf8');
  return { path: absolute, bytes: Buffer.byteLength(String(content ?? '')) };
}

export function listDir(dirPath = '.', { cwd = process.cwd() } = {}) {
  const absolute = resolveWorkspacePath(dirPath, { cwd });
  const entries = fs.readdirSync(absolute, { withFileTypes: true }).slice(0, 200).map((entry) => {
    const full = path.join(absolute, entry.name);
    let size = null;
    try {
      size = entry.isFile() ? fs.statSync(full).size : null;
    } catch {
      // ignore
    }
    return { name: entry.name, type: entry.isDirectory() ? 'dir' : 'file', size };
  });
  return { path: absolute, entries };
}

/** Validate and normalize an open_url target; throws `INVALID_URL`. */
export function normalizeOpenUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    throw toolError(`Invalid URL: ${raw}`, 'INVALID_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw toolError(`Only http(s) URLs are allowed, got ${parsed.protocol}`, 'INVALID_URL');
  }
  if (parsed.username || parsed.password) {
    throw toolError('URLs with embedded credentials are not allowed', 'INVALID_URL');
  }
  return parsed.href;
}

/**
 * Pure command builder for opening a URL. No shell is involved: the URL is a
 * single argv element, so `&`, `|`, quotes and spaces cannot inject commands.
 */
export function buildOpenCommand(url) {
  const href = normalizeOpenUrl(url);
  if (process.platform === 'win32') {
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', href], url: href };
  }
  if (process.platform === 'darwin') {
    return { command: 'open', args: [href], url: href };
  }
  return { command: 'xdg-open', args: [href], url: href };
}

export function openUrl(url) {
  let built;
  try {
    built = buildOpenCommand(url);
  } catch (error) {
    return { error: error.message, ...(error.code ? { code: error.code } : {}) };
  }
  spawn(built.command, built.args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return { opened: built.url };
}

function resolveAuditFile(auditLog, cwd) {
  if (auditLog === false || auditLog === null || auditLog === undefined || auditLog === '') return null;
  if (auditLog === true) return path.resolve(cwd, DEFAULT_AUDIT_RELATIVE_PATH);
  return path.resolve(cwd, String(auditLog));
}

function summarizeForAudit(tool, result) {
  if (!result || typeof result !== 'object') return { value: redactSecrets(String(result)).slice(0, 200) };
  const summary = {
    ok: result.ok ?? null,
    code: result.code ?? null,
    timedOut: result.timedOut ?? null,
    error: result.error ? redactSecrets(String(result.error)).slice(0, 300) : null
  };
  if (tool === 'shell') {
    summary.stdoutBytes = typeof result.stdout === 'string' ? result.stdout.length : 0;
    summary.stderrBytes = typeof result.stderr === 'string' ? result.stderr.length : 0;
    summary.stdoutTruncated = Boolean(result.stdoutTruncated);
    summary.stderrTruncated = Boolean(result.stderrTruncated);
    summary.outputLimit = Boolean(result.outputLimit);
  }
  if (tool === 'write_file') {
    summary.path = result.path ? redactSecrets(result.path) : null;
    summary.bytes = result.bytes ?? null;
  }
  if (tool === 'open_url') {
    summary.opened = result.opened ? redactSecrets(String(result.opened)) : null;
  }
  return summary;
}

function appendAudit(auditFile, record) {
  try {
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    fs.appendFileSync(auditFile, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // The audit trail must never break the tool loop.
  }
}

const AUDITED_TOOLS = new Set(['shell', 'write_file', 'open_url']);
const AUDIT_ARG_STRING_LIMIT = 1000;

function truncateForAudit(value) {
  if (typeof value === 'string') {
    return value.length > AUDIT_ARG_STRING_LIMIT
      ? `${value.slice(0, AUDIT_ARG_STRING_LIMIT)}…[truncated]`
      : value;
  }
  if (Array.isArray(value)) return value.map((item) => truncateForAudit(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = truncateForAudit(item);
    return out;
  }
  return value;
}

function auditArgsFor(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return redactDeep(truncateForAudit(args ?? {}));
  }
  const safe = { ...args };
  if (tool === 'write_file' && typeof safe.content === 'string') {
    safe.content = `[omitted from audit: ${Buffer.byteLength(safe.content)} bytes]`;
  }
  return redactDeep(truncateForAudit(safe));
}

function redactToolResult(result) {
  if (!result || typeof result !== 'object') return result;
  const out = { ...result };
  let changed = false;
  for (const key of ['stdout', 'stderr', 'text', 'error', 'opened']) {
    if (typeof out[key] === 'string') {
      const safe = redactSecrets(out[key]);
      if (safe !== out[key]) {
        out[key] = safe;
        changed = true;
      }
    }
  }
  if (changed) out.redacted = true;
  return out;
}

function toToolResult(error) {
  if (error && error.code === 'WORKSPACE_ESCAPE') {
    return { error: error.message, code: 'WORKSPACE_ESCAPE', hint: 'Stay inside the workspace directory.' };
  }
  if (error && error.code === 'INVALID_CWD') {
    return { error: error.message, code: 'INVALID_CWD' };
  }
  return { error: error?.message ?? String(error), ...(error?.code ? { code: error.code } : {}) };
}

/**
 * Execute one model-requested tool call.
 *
 * `auditLog`: `true` writes `.gagent/audit.log` under `cwd`, a string overrides
 * the file, `false` disables it. Auditing is enabled by default; pass `false`
 * from tests or one-off internal calls that must not append to a real log.
 */
export async function executeTool(call, options = {}) {
  const {
    yes = false,
    cwd = process.cwd(),
    allowDestructive = false,
    allowOpen = false,
    auditLog = true
  } = options;
  const tool = call && typeof call === 'object' ? call.tool : undefined;
  const startedAt = Date.now();
  const auditFile = AUDITED_TOOLS.has(tool) ? resolveAuditFile(auditLog, cwd) : null;
  const finish = (result) => {
    if (auditFile) {
      appendAudit(auditFile, {
        ts: new Date().toISOString(),
        tool,
        args: auditArgsFor(tool, call?.args ?? {}),
        result: summarizeForAudit(tool, result),
        durationMs: Date.now() - startedAt
      });
    }
    return result;
  };

  if (!tool || !TOOL_NAMES.includes(tool)) {
    return { error: `Unknown tool: ${tool ?? '(missing)'}` };
  }

  const args = call.args ?? {};
  const validationError = validateToolArgs(tool, args);
  if (validationError) {
    return finish({ error: `Invalid arguments: ${validationError}`, code: 'INVALID_ARGS' });
  }

  if (tool === 'open_url') {
    try {
      normalizeOpenUrl(args.url);
    } catch (error) {
      return finish(toToolResult(error));
    }
  }

  const needsYes = tool === 'shell' || tool === 'write_file' || (tool === 'open_url' && !allowOpen);
  if (needsYes && !yes) {
    return finish({
      error: 'Confirmation required',
      hint: tool === 'open_url'
        ? 'Re-run with --yes (or --allow-open) to allow opening URLs.'
        : 'Re-run with --yes to allow shell commands and file writes.'
    });
  }

  if (tool === 'shell' && !allowDestructive) {
    const match = findDestructiveCommand(args.command);
    if (match) {
      return finish({
        error: `Destructive command blocked (${match.id}): ${match.reason}. Re-run with --allow-destructive to override.`,
        code: 'DESTRUCTIVE_BLOCKED'
      });
    }
  }

  try {
    switch (tool) {
      case 'shell':
        return finish(redactToolResult(await runShell(args.command, { cwd, timeoutMs: args.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS })));
      case 'read_file':
        return finish(redactToolResult(readFile(args.path, { cwd })));
      case 'write_file':
        return finish(redactToolResult(writeFile(args.path, args.content, { cwd })));
      case 'list_dir':
        return finish(redactToolResult(listDir(args.path ?? '.', { cwd })));
      case 'open_url':
        return finish(redactToolResult(openUrl(args.url)));
      default:
        return { error: `Unknown tool: ${tool}` };
    }
  } catch (error) {
    return finish(redactToolResult(toToolResult(error)));
  }
}
