import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const TOOL_NAMES = ['shell', 'read_file', 'write_file', 'list_dir', 'open_url'];
export const MAX_TOOL_OUTPUT = 8000;

function truncate(value, limit = MAX_TOOL_OUTPUT) {
  const text = String(value ?? '');
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

function runProcess(command, args, { cwd = process.cwd(), timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, timedOut: true, stdout, stderr });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > MAX_TOOL_OUTPUT * 2) child.kill();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => finish({ code: null, error: error.message, stdout, stderr }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

export async function runShell(command, { cwd = process.cwd(), timeoutMs = 30000 } = {}) {
  if (!command || !command.trim()) return { error: 'Empty command' };
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? process.env.PWSH_PATH || 'pwsh' : '/bin/sh';
  const args = isWindows ? ['-NoProfile', '-Command', command] : ['-lc', command];
  const result = await runProcess(shell, args, { cwd, timeoutMs });
  return {
    ok: result.code === 0,
    code: result.code,
    timedOut: result.timedOut ?? false,
    stdout: truncate(result.stdout).text,
    stderr: truncate(result.stderr).text,
    ...(result.error ? { error: result.error } : {})
  };
}

export function readFile(filePath, { limit = MAX_TOOL_OUTPUT } = {}) {
  const absolute = path.resolve(filePath);
  const data = fs.readFileSync(absolute, 'utf8');
  const truncated = data.length > limit;
  return { path: absolute, bytes: Buffer.byteLength(data), text: truncated ? data.slice(0, limit) : data, truncated };
}

export function writeFile(filePath, content) {
  const absolute = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, String(content ?? ''), 'utf8');
  return { path: absolute, bytes: Buffer.byteLength(String(content ?? '')) };
}

export function listDir(dirPath = '.') {
  const absolute = path.resolve(dirPath);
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

export function openUrl(url) {
  if (!/^https?:\/\//i.test(url)) return { error: 'Only http(s) URLs are allowed' };
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
  return { opened: url };
}

export async function executeTool(call, { yes = false, cwd = process.cwd() } = {}) {
  if (!call || typeof call !== 'object' || !TOOL_NAMES.includes(call.tool)) {
    return { error: `Unknown tool: ${call?.tool ?? '(missing)'}` };
  }
  const args = call.args ?? {};
  const sideEffect = call.tool === 'shell' || call.tool === 'write_file';
  if (sideEffect && !yes) {
    return {
      error: 'Confirmation required',
      hint: 'Re-run with --yes to allow shell commands and file writes.'
    };
  }
  try {
    switch (call.tool) {
      case 'shell':
        return await runShell(args.command, { cwd, timeoutMs: args.timeoutMs ?? 30000 });
      case 'read_file':
        return readFile(args.path);
      case 'write_file':
        return writeFile(args.path, args.content);
      case 'list_dir':
        return listDir(args.path ?? '.');
      case 'open_url':
        return openUrl(args.url);
      default:
        return { error: `Unknown tool: ${call.tool}` };
    }
  } catch (error) {
    return { error: error.message };
  }
}
