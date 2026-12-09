#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { CookieJar } from './http.mjs';
import { ask, GoogleRefusedError } from './google.mjs';
import { auth } from './auth-chrome.mjs';
import { runAgent } from './agent.mjs';

const DEFAULT_COOKIE_FILE = path.resolve('.gagent', 'cookies.json');

function usage() {
  return `gagent — Google AI Mode CLI (test bench)

Usage:
  node src/cli.mjs auth [--wait 8000] [--headless] [--keep-open]
  node src/cli.mjs ask "вопрос" [--json] [--cookies FILE] [--lang ru]
  node src/cli.mjs agent "задача" [--yes] [--json] [--max-steps 6] [--cookies FILE]

Commands:
  auth    Open a dedicated Chrome profile, load AI Mode and save Google cookies.
  ask     Ask AI Mode through the browserless HTTP flow and print the answer.
  agent   Run a local tool-call loop: shell, read_file, write_file, list_dir, open_url.

Notes:
  - Cookies are stored in .gagent/cookies.json and are gitignored.
  - agent side-effect tools (shell, write_file) require --yes.
  - This is an unofficial client. Automated Google access can hit CAPTCHA/ToS limits.
`;
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') flags.json = true;
    else if (token === '--yes') flags.yes = true;
    else if (token === '--headless') flags.headless = true;
    else if (token === '--keep-open') flags.keepOpen = true;
    else if (token === '--help' || token === '-h') flags.help = true;
    else if (token === '--wait') flags.wait = Number(argv[++i]);
    else if (token === '--max-steps') flags.maxSteps = Number(argv[++i]);
    else if (token === '--cookies') flags.cookies = argv[++i];
    else if (token === '--lang') flags.lang = argv[++i];
    else positional.push(token);
  }
  return { flags, positional };
}

function loadCookies(flags) {
  const file = flags.cookies ? path.resolve(flags.cookies) : DEFAULT_COOKIE_FILE;
  if (!fs.existsSync(file)) {
    throw new Error(`Cookie file not found: ${file}\nRun: node src/cli.mjs auth`);
  }
  return { jar: CookieJar.fromFile(file), file };
}

function printError(error) {
  if (error instanceof GoogleRefusedError) {
    console.error(`ERROR: ${error.message}`);
    console.error(JSON.stringify(error.details, null, 2));
    console.error('Hint: re-run `node src/cli.mjs auth` to refresh cookies/consent.');
  } else {
    console.error(`ERROR: ${error.message}`);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);

  if (!command || command === 'help' || flags.help) {
    console.log(usage());
    return;
  }

  if (command === 'auth') {
    const result = await auth({
      waitMs: Number.isFinite(flags.wait) ? flags.wait : 8000,
      headless: Boolean(flags.headless),
      keepOpen: Boolean(flags.keepOpen)
    });
    if (flags.json) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    else {
      console.log(`Saved ${result.count} Google cookies to ${result.cookieFile}`);
      console.log(`Cookie names: ${result.names.join(', ')}`);
      console.log(result.reused ? 'Reused existing debug browser.' : 'Closed the auth browser.');
    }
    if (result.keptOpen) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      process.exit(0);
    }
    return;
  }

  if (command === 'ask') {
    const prompt = positional.join(' ').trim();
    if (!prompt) throw new Error('Prompt is empty. Usage: gagent ask "..."');
    const { jar, file } = loadCookies(flags);
    const result = await ask(prompt, { cookies: jar, lang: flags.lang || 'ru' });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, answer: result.answer, elapsedMs: result.elapsedMs, cookieFile: file }, null, 2));
    } else {
      console.log(result.answer);
    }
    return;
  }

  if (command === 'agent') {
    const task = positional.join(' ').trim();
    if (!task) throw new Error('Task is empty. Usage: gagent agent "..."');
    const { jar, file } = loadCookies(flags);
    if (!flags.yes) {
      console.error('Note: shell/write_file are disabled without --yes. Read-only tools still work.');
    }
    const result = await runAgent(task, {
      askFn: (prompt) => ask(prompt, { cookies: jar, lang: flags.lang || 'ru' }),
      yes: Boolean(flags.yes),
      maxSteps: Number.isFinite(flags.maxSteps) ? flags.maxSteps : 6,
      onStep: (step) => {
        if (!flags.json) {
          console.error(`[${step.step}] ${step.tool} ${JSON.stringify(step.args)}`);
          console.error(`    -> ${JSON.stringify(step.result).slice(0, 600)}`);
        }
      }
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: !result.failed, ...result, cookieFile: file }, null, 2));
    } else {
      console.log(result.final);
    }
    if (result.failed) process.exitCode = 1;
    return;
  }

  throw new Error(`Unknown command: ${command}\n\n${usage()}`);
}

main().catch((error) => {
  printError(error);
  process.exitCode = 1;
});
