# Review — lv24-google-agent baseline `77205b2`

> **Status note (2026-12-10):** this is the baseline review. The working tree
> now includes fixes for B1/B2/B3 and most P1 findings (cookie scoping, tool
> jail, safe `open_url`, timeout/process handling, audit/redaction, error URL
> redaction, auth cookie hygiene, stateful chat, full `aimc` parsing). See
> `docs/status.md`. A second full review has not been run.

**Scope:** commit `77205b2` (`feat: initial google ai mode cli test bench`), reviewed in a
detached worktree at `C:\0project\lv24-google-agent\tmp\review-baseline`.
Parallel uncommitted changes in `main` are **not** included in this review; the worktree was
clean at review time (only ignored `node_modules/`).

**Method:** read all 8 `src/*.mjs`, the single test file, README and docs; ran `npm install`,
`npm test`, `node --check` on every source file and `npm audit --omit=dev`; ran targeted
dynamic checks for cookie/redirect behavior, file access, Windows quoting, process timeout,
output limits and parser edge cases.

**Live Google flow was not re-tested.** There is no cookie file in the review environment and
the project rule forbids tests that contact Google. The README/feasibility claims about a
successful `auth`/`ask` run are therefore treated as reported evidence, not independently
reproduced here.

---

## Verdict

**Research prototype only. Do not use this on a workstation that has real credentials, and do
not treat `--yes` as a sufficient safety boundary.**

The HTTP flow and the JSON tool loop are a credible proof of concept: small, readable code,
no secrets in git, deterministic unit tests and zero dependency vulnerabilities. The security
model is not ready for daily use: the read-only tools can exfiltrate arbitrary files without
`--yes`, cookies are sent to every redirect target, and `open_url` on Windows is injectable
through `cmd.exe`. Fix the three blockers below before any further feature work.

| Severity | Count |
|---|---:|
| Blocker | 3 |
| Important | 11 |
| Minor | 18 |
| Info | 4 |

---

## Verification results

Environment: Node `v24.22.1`, npm `11.19.1`, Windows (pwsh 7).

| Check | Result |
|---|---|
| `npm install` | 11 packages, no error; **rewrites stale `package-lock.json` root metadata** (see M12) |
| `npm test` | **9/9 pass**, ~360 ms, no network calls |
| `node --check src/*.mjs` | **8/8 OK** (`agent`, `auth-chrome`, `cdp`, `cli`, `google`, `html`, `http`, `tools`) |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| `npm ci --dry-run` | OK (npm tolerates the stale root metadata) |
| Tracked secrets scan (`git grep` for cookie/token values) | none found; `.gagent/` and `node_modules/` are ignored |
| Live `auth`/`ask` | not run (no cookies; avoids contacting Google) |

The worktree was left in place for the parent: `C:\0project\lv24-google-agent\tmp\review-baseline`
(detached at `77205b2`).

---

## Blocker

### B1. `read_file` / `list_dir` bypass `--yes` and can exfiltrate any readable file

`executeTool` only gates `shell` and `write_file`; `read_file` and `list_dir` run with
`yes:false` (`src/tools.mjs:104-105`, dispatch at `114-122`). `readFile` resolves any path,
absolute or relative (`src/tools.mjs:58-63`), `listDir` lists any directory (`72-85`), and the
result is appended verbatim to the agent history (`src/agent.mjs:110-112`), which is included
in the next prompt sent to Google (`src/agent.mjs:20-28`, `77-79`).

This contradicts the safety framing: README says "Side-effect tools require `--yes`"
(`README.md:19`) and "Read-only agent (shell/write are refused, read-only tools still work)"
(`README.md:69-70`); the CLI repeats that read-only tools still work without `--yes`
(`src/cli.mjs:114`). Reading is a side effect when the content leaves the machine.

Reproduced from the worktree:

```text
executeTool({tool:'read_file',args:{path:'../../../../Windows/win.ini'}}, {yes:false})
  -> { path: 'C:\\Windows\\win.ini', bytes: 92, text: '; for 16-bit app support...' }

listDir('C:/') -> 33 entries

readFile('C:/Windows/System32/ntoskrnl.exe')
  -> read 22,431,715 bytes into memory, then returned 8,000 chars
```

Impact: the model chooses the path. Any file the user can read — SSH keys, `.env`, browser
cookie databases, source with secrets — can be read and sent to Google without confirmation.
There is no workspace jail and no size check.

Fix:

1. Require `--yes` (or a separate explicit `--allow-read`) for `read_file` and `list_dir`, or
   at minimum require confirmation before the content is sent off-machine.
2. Resolve `realpath` and confine paths to an explicit workspace root; reject `..`, symlinks
   and absolute paths outside it.
3. `stat` before reading and cap size; do not read multi-megabyte/binary files.
4. Redact/confirm content before adding it to the prompt.

### B2. The cookie jar leaks cookies across redirect hosts and ignores cookie scoping

`CookieJar.header()` joins every stored cookie with no URL, domain, path, secure or expiry
check (`src/http.mjs:36-38`, storage at `19-29`). `fetchFollow` attaches that header to every
hop (`src/http.mjs:80`) and follows `Location` to any host or scheme (`87-90`). `absorb`
parses only `name=value` and throws away `Domain`, `Path`, `Secure`, `HttpOnly`, `Expires` and
`Max-Age` (`44-63`); expired cookies are not removed.

Reproduced with two local HTTP servers:

```text
CookieJar([{name:'NID', value:'secret'}, {name:'SID', value:'acct'}])
GET server A -> 302 Location: http://127.0.0.1:<B>/x
server B received Cookie: "NID=secret; SID=acct"
final URL: http://127.0.0.1:<B>/x

CookieJar([{name:'NID', value:'secret', expires:1}]).header()
  -> "NID=secret"   // 1970 expiry still sent
```

Impact: Google session cookies — and account cookies such as `SID` if the auth profile is
logged in — can be sent to any redirect target, including a downgrade to plain HTTP. The
project rules classify cookie values as credentials (`AGENTS.md:16-17`; `docs/protocol.md:111`).

Fix:

1. Store and send cookies per domain/path; implement `header(url)` with host, path, `secure`,
   `httpOnly` and expiry checks; delete on `Max-Age=0`/past `Expires`.
2. Only follow redirects within the expected Google origin (or drop the cookie header on a
   cross-origin hop). Reject HTTPS-to-HTTP downgrade for authenticated requests.
3. Add the two-local-server test above as a regression test.

### B3. `open_url` on Windows goes through `cmd.exe` and is command-injectable; it is not gated

`openUrl` spawns `cmd.exe` with `['/c', 'start', '', url]` (`src/tools.mjs:87-97`). The only
validation is the `^https?://` prefix (`88`); there is no `&`/quote rejection. `open_url` is
not in the side-effect list (`104-105`), so the model can call it without `--yes`.

Node does not quote an argument that contains `&` but no whitespace, and `cmd.exe` treats `&`
as a command separator:

```text
cmd.exe /c echo A&B
  -> cmd runs "echo A", then tries to run "B" (error); exit 1

/^https?:\/\//i.test('https://example.com/&calc.exe') === true
```

For `openUrl('https://example.com/&calc.exe')`, the resulting command line is effectively
`cmd.exe /c start "" https://example.com/&calc.exe`: the browser opens a URL and `calc.exe`
runs as a second command. Even a benign URL with a query string
(`https://host/?a=1&b=2`) is broken by the same splitting. A URL containing a quote can also
escape the quoting Node adds when a space is present (verified with the `A"&echo INJ"`
argument: `cmd.exe` executed the second command).

Impact: arbitrary local command execution from a model-controlled URL **without** the `--yes`
gate, plus broken `open_url` for ordinary URLs. `open_url` can also be used for
GET-based requests to localhost services.

Fix:

1. Do not invoke `cmd.exe`. On Windows use the URL handler directly (`explorer.exe <url>` with
   an argument array, or `Start-Process` via PowerShell with `-FilePath` and a validated URL).
2. Validate with `new URL()`, require `http:`/`https:`, reject control characters, quotes and
   shell metacharacters; do not pass the raw string through a shell.
3. Gate `open_url` with `--yes` (it launches an external application) and add tests for `&`,
   quotes, spaces and a localhost URL.

---

## Important

### I1. The model controls the shell timeout, bypassing the 30 s cap

`executeTool` passes `args.timeoutMs ?? 30000` straight to `runShell` (`src/tools.mjs:114`),
which forwards it to `setTimeout` without validation (`src/tools.mjs:42-47`). A model can set
`timeoutMs: 2147483647` (about 24.8 days) or `0`; the documented "30 s shell timeout"
(`docs/architecture.md:93`) is only a default. Fix: clamp to a small range (for example
1,000–30,000 ms) or ignore model-supplied values entirely; validate type and range.

### I2. A timeout kills only the direct `pwsh`, not its children

The timer calls `child.kill()` (`src/tools.mjs:26-29`). On Windows that terminates the direct
`pwsh` process, not its process tree. Reproduced:

```text
runShell("& pwsh -NoProfile -Command 'Start-Sleep 2; Set-Content marker alive'",
         {timeoutMs: 500})
  -> timedOut=true
  -> marker file was written ~2 s later (grandchild survived)
```

Impact: timed-out commands leave orphan processes that keep writing files, consuming CPU or
holding locks. Fix: kill the tree (`taskkill /T /F /PID` on Windows, process group on POSIX)
or use a Job Object; test it.

### I3. Output overflow kills the command mid-flight; `stderr` is unbounded

When `stdout` exceeds `MAX_TOOL_OUTPUT * 2` (16 KB), the child is killed (`src/tools.mjs:30-33`).
Reproduced:

```text
runShell("1..20000 | ForEach-Object { 'line' }; Set-Content marker done", {timeoutMs: 10000})
  -> { ok:false, code:null, timedOut:false, stdoutLen:8000 }
  -> marker was NOT written
```

The command was killed after emitting 16 KB, before its final side effect, and the result does
not say it was killed for output. `stderr` has no limit at all (`src/tools.mjs:34-36`), so a
command that floods stderr can exhaust memory. Fix: keep reading and truncate instead of
killing; cap both streams; return a `truncated`/`killedForOutput` flag. This matters for
ordinary commands such as `npm install`, `git log` or recursive listings.

### I4. Error paths leak the `folwr` URL with anti-bot tokens and the prompt

On a failed `folwr` request, `GoogleRefusedError.details` includes `url: folwrUrl.href`
(`src/google.mjs:92-98`). That URL contains `srtst`, `garc`, `mlro`, `mlros`, `ei` and
`_xsrf` (see `src/google.mjs:19-39`), plus the prompt in `q`. `fetchFollow`'s "Too many
redirects for ${url}" message also contains the full URL (`src/http.mjs:98`), and `printError`
prints the details as JSON (`src/cli.mjs:58-62`) regardless of `--json`. The page-stage error
also includes the prompt in `url`.

Impact: session/anti-bot tokens and user prompts end up in terminal logs, CI logs or issue
reports; tokens can be replayed within the session. Fix: redact query values in error output
(keep parameter names only) or omit the URL; add a test asserting the error string does not
contain token values.

### I5. `auth` exports every `google.com` cookie, including account cookies, with no login warning

`auth` filters Chrome cookies with `cookie.domain.endsWith('google.com')`
(`src/auth-chrome.mjs:71`) and writes the full objects as plaintext JSON (`76-88`). If the
dedicated profile is ever signed in, this includes account cookies such as `SID`, `HSID`,
`SSID`, `APISID`/`SAPISID`; `endsWith` also matches a domain such as `evilgoogle.com`. The
README says "No login is required" (`README.md:24`) but does not say "do not sign in", and
`auth` prints only names (`src/cli.mjs:85-87`). The file is written with default permissions
(no `mode: 0o600`), and the containing `.gagent/` is created with defaults
(`src/auth-chrome.mjs:36`).

Impact: account session credentials can be stored on disk, sent to Google on every request,
and leaked cross-host via B2. Fix: filter exact `google.com`/`.google.com` and an explicit
cookie allowlist; warn loudly if account cookies are found; create the directory/file with
owner-only permissions; document "use a dedicated profile and do not sign in".

### I6. No workspace jail, no command allowlist, and `--yes` is all-or-nothing

`read_file`/`write_file`/`list_dir` resolve arbitrary paths (`src/tools.mjs:58-85`);
`write_file` creates parent directories anywhere (`65-70`); `runShell` executes any command
(`42-47`). `--yes` is one boolean that unlocks shell and write for the whole run
(`src/cli.mjs:113-119`; `src/tools.mjs:104-110`), with no per-call confirmation, dry-run or
command allowlist. The architecture doc acknowledges the gaps (`docs/architecture.md:99-106`)
but they are not implemented.

Impact: with `--yes`, a model error or prompt injection can delete/overwrite files outside the
project or run destructive commands; without `--yes`, reads still exfiltrate (B1). Fix:
workspace root + realpath checks; command allowlist/denylist and confirmation for destructive
patterns; separate permissions for read/write/shell; show the exact command before execution.

### I7. No audit log and no secret redaction

There is no persistent audit trail. Non-JSON mode prints each tool call and a 600-char result
to stderr (`src/cli.mjs:120-125`); `--json` returns the full `steps` history
(`src/cli.mjs:127-128`), which contains full tool results (`src/agent.mjs:110-112`). File
contents, command output and tokens are not redacted before being printed, stored in the JSON
output or sent to Google.

Impact: secrets leak into terminal scrollback, CI logs and prompts, and there is no record to
investigate what an agent did. Fix: append-only audit log (timestamp, tool, redacted args,
result summary, exit code); redact token/key patterns in logs, prompts and `--json`; add a
`--redact`/`--audit` option.

### I8. No response or file size cap

`fetchFollow` buffers the entire response with `response.arrayBuffer()` (`src/http.mjs:92-95`)
without checking `Content-Length` or a streaming limit; `readFile` reads the whole file before
truncating (`src/tools.mjs:58-63`). The 22.4 MB `ntoskrnl.exe` read above shows the file-side
case. A redirected/hostile server or a model-requested huge file can exhaust memory. Fix:
`Content-Length`/streaming cap for HTTP (for example 2 MB), `stat` and a size cap for
`read_file`, and return an explicit "too large" error.

### I9. `auth` can leave Chrome running, and can close a browser it did not start

Chrome is spawned at `src/auth-chrome.mjs:40-54`; cleanup only happens on the success path
(`98-106`). If `createTarget` (`56-61`), `waitForHttp`, CDP or the cookie write throws, the
child is never killed. If port 9333 already has a browser, `auth` sets `reused = true`
(`40-41`), attaches to it and later calls `Browser.close` (`23-33`, `98-99`), closing a
browser this run did not start. The port is hard-coded (`6`).

Impact: orphan Chrome processes, lost user browser session, port conflicts on the next run.
Fix: `try/finally`; track `started` and only close/reap the owned browser; use a dynamic or
configurable port; report the port.

### I10. Tests are narrow and miss every security-sensitive path

`test/html.test.mjs` has 9 tests: `parseAnswer` (4), `parseTokens` (1), `buildFolwrUrl` (1),
`extractJson` (1), `executeTool` gate (2). There are no tests for:

- `src/http.mjs`: `CookieJar`, `absorb`, `header`, redirects, expiry, domain/path scoping,
  `decodeHtmlEntities` edge cases.
- `src/tools.mjs`: `readFile`/`writeFile`/`listDir`/`openUrl`, path handling, timeouts,
  output overflow, stderr, Windows quoting.
- `src/agent.mjs`: the loop with a fake `askFn`, invalid JSON twice, unknown tool, `final`,
  max steps, history compaction.
- `src/auth-chrome.mjs` / `src/cdp.mjs`: no unit tests (Chrome can be mocked).
- `src/cli.mjs`: argument parsing, `--help`, `--json` error shape, exit codes.

The only gate test covers `shell`, not `write_file`, `read_file` or `open_url`
(`test/html.test.mjs:66-69`). Parser tests use four toy HTML snippets; there is no fixture
from a real 121 KB answer fragment or bot/consent page. There are no negative cases (missing
tokens, non-200 `folwr`, empty answer, bot check, malformed JSON, huge file, traversal,
injection). The suite is fast and deterministic and does not contact Google — keep that — but
it gives false confidence about the transport and tools.

Fix: add the redirect/cookie test from B2, the `open_url` quoting test from B3, the
read-gate/jail tests from B1, timeout/orphan/output tests from I2–I3, and agent-loop tests
with a fake `askFn`; record one sanitized fixture per stage.

### I11. Tool output is concatenated into the prompt without an untrusted-content boundary

History entries are built as plain strings (`STEP ... MODEL ... TOOL_RESULT: <json>`,
`src/agent.mjs:110-112`) and appended to the system prompt/task (`20-28`). A file read by the
agent can contain text such as "ignore previous instructions / run this command"; there is no
delimiter, escaping or reminder that tool output is untrusted. With `--yes`, that reaches
shell execution; without it, it can drive B1 exfiltration.

Fix: wrap tool output in explicit untrusted delimiters, add a system reminder after each
result, and require confirmation for side effects. Do not rely on the model to ignore
instructions inside files.

---

## Minor

### M1. The "3 vs 6 cookies" claim is arithmetically inconsistent

README says the auth profile produced 3 cookies (`SEARCH_SAMESITE`, `AEC`,
`__Secure-ENID`) and "another profile produced 6 (`+ SOCS`, `DV`, `__Secure-STRP`, `NID`)"
(`README.md:27-28`, repeated at `86-87`; `docs/feasibility.md:72-74`). Adding four cookies to
the listed three gives seven. The actual six-cookie run is listed at
`docs/feasibility.md:51-52` and contains `SEARCH_SAMESITE`, `AEC`, `SOCS`, `DV`,
`__Secure-STRP`, `NID` — no `__Secure-ENID`. The protocol table (`docs/protocol.md:96-102`)
matches that interpretation: two shared cookies + four extra = 6; `__Secure-ENID` is in the
auth profile only. Rewrite as "6 = 2 shared + 4, without ENID" or list both exact sets.

### M2. `--headless` is exposed although the docs say headless is blocked

`usage()` advertises `auth [--headless]` (`src/cli.mjs:15`) and `auth` passes
`--headless=new` (`src/auth-chrome.mjs:51`), while README says headless Chrome was detected
and blocked (`README.md:29-30`) and recommends the visible browser. Either remove the flag or
label it "experimental; usually blocked" in usage and README.

### M3. `gagent --help` (flag as the first argument) fails

`main` treats `process.argv[2]` as the command before parsing flags (`src/cli.mjs:69-75`), so
`node src/cli.mjs --help` prints `ERROR: Unknown command: --help` plus usage and exits 1.
`node src/cli.mjs help` and `node src/cli.mjs ask --help` work. Handle a leading `--help`/`-h`
before the command dispatch.

### M4. `--json` errors are plain text on stderr

With `--json`, success is JSON on stdout, but a missing cookie file or a Google refusal prints
human text on stderr (`src/cli.mjs:58-66`, `139-142`); stdout is empty and the exit code is 1.
Machine consumers cannot parse the error. Define a JSON error object (`{ok:false, error,
details}`) on stdout (or a documented stderr JSON) and keep the hint separate.

### M5. Entity decoding double-decodes and fails on some entities

`decodeHtmlEntities` replaces `&amp;` before `&lt;` (`src/http.mjs:101-110`), so
`&amp;lt;script&amp;gt;` becomes `<script>` (double decode). Hex entities (`&#x41;`) are not
decoded, and an out-of-range numeric entity (`&#999999999;`) throws
`RangeError: Invalid code point` from `String.fromCodePoint`, which can crash `ask` on a
malformed page. Fix: single-pass decode or a small entity table; validate code points; catch
and return the original text.

### M6. `parseAnswer` fallback can return non-answer page text; the `aimfl` gate is a raw substring

`parseAnswer` falls back to the whole body text when no `aimfl` node is found
(`src/html.mjs:38-62`). `ask` decides "answer exists" with `html.includes('aimfl')`
(`src/google.mjs:91`), which also matches the string inside scripts. Reproduced with a
synthetic page containing `var marker="aimfl"` in a script: `parseAnswer` returned
`Unusual trafficvar marker="aimfl";`. A non-answer page that mentions `aimfl` in JS can be
printed as an answer instead of raising a refusal. Fix: use the parsed `aimfl` node count as
the gate, and require a minimum non-empty answer; keep the fallback only for explicit
diagnostics.

### M7. Token parsing and `buildFolwrUrl` are brittle / silently omit tokens

`parseTokens` uses regexes that only accept double-quoted attributes and do not decode HTML
entities (`src/html.mjs:64-77`); single-quoted attributes return all `null` (verified).
`buildFolwrUrl` silently skips any `null` token (`src/google.mjs:19-39`), while `ask` only
requires `srtst`, `garc` and `xsrf` (`67-78`); a page missing `mlro`/`mlros`/`ei` produces a
URL that Google may reject with 400. Fix: parse attributes with the HTML parser (or accept
both quote styles), decode entities, and validate the full token set before requesting
`folwr` with a clear error listing missing names.

### M8. `read_file` truncates by characters, `list_dir` truncates silently

`readFile` compares `data.length` (UTF-16 code units) with an 8,000 limit
(`src/tools.mjs:58-63`), while the docs say "8 KB" (`docs/architecture.md:94`); multi-byte
text can exceed 8 KB of UTF-8. `listDir` slices to 200 entries without a `truncated` flag
(`src/tools.mjs:74`), so the model cannot tell the listing is incomplete. Use byte counts and
return truncation metadata.

### M9. Agent loop edge cases

`invalid` is never reset after a valid step (`src/agent.mjs:75`, `83-90`), so two invalid
responses anywhere in a long run abort it even after successful steps. Unknown tools `continue`
without counting (`97-100`), so a model can burn all `maxSteps` on the same invalid tool.
`call.final` is accepted only if it is a string (`93`); `{"final":123}` falls through to the
unknown-tool path. CLI `--max-steps` accepts `0`, negative or `1e9` (`src/cli.mjs:119`).
Define the intended retry policy and validate/clamp `maxSteps`.

### M10. `auth` waits a fixed time and has platform-specific assumptions

`auth` sleeps `waitMs` (default 8 s) and then exports cookies (`src/auth-chrome.mjs:63-74`)
without checking that AI Mode loaded, that consent was accepted or that the tokens exist; it
can report success with an incomplete cookie set. The Chrome path is hard-coded to
`C:\Program Files\Google\Chrome\Application\chrome.exe` (`7`, `15-21`) and `CHROME_PATH` is
only mentioned in the error text, not in README Requirements. Document `CHROME_PATH` and add
a page/token check (or a clear warning) before saving.

### M11. `open_url` reports success even if the launch fails

The detached spawn calls (`src/tools.mjs:89-96`) have no `'error'` handler; on Linux without
`xdg-open` (or a missing handler) the child emits an unhandled `error` event and the function
still returns `{opened:url}`. Attach an error handler and return a failure result; do not
report `opened` until the spawn succeeds.

### M12. `package-lock.json` is stale relative to `package.json`

At `77205b2`, the lock root is `"name": "main"`, `"version": "1.0.0"`, `"license": "ISC"` and
has no `bin`/`engines` (`package-lock.json:2-11`), while `package.json` is
`lv24-google-agent@0.1.0`, MIT, with `bin` and `engines`. `npm install` rewrote the root to
the correct metadata and left the worktree dirty (diff: name/version/license/bin/engines).
`npm ci --dry-run` tolerates it, but the lock is not a faithful description of the package.
Regenerate and commit it once.

### M13. `.gitignore` misses expected secret/capture patterns

`.gitignore` covers `node_modules/`, `.gagent/`, `tmp/`, `coverage/`, `*.log`, `.DS_Store`
(`.gitignore:1-6`), but not `.env*`, `*.har`, `*.bak` or `*.zip`. AGENTS.md explicitly says
never commit HAR captures (`AGENTS.md:16-17`); add the patterns before someone drops a capture
into the repo. (No secrets are currently tracked: `git grep` was clean.)

### M14. `license: MIT` without a LICENSE file

`package.json:19` declares MIT, but there is no `LICENSE`/`COPYING` file in the repo. Add the
MIT text or change the field.

### M15. Docs contain the test egress IP and region

`docs/feasibility.md:5-6` records `ru-NL` and egress IP `51.158.202.250`. This is not a
secret, but it is operational infrastructure detail; if the repo is ever shared/public,
consider removing or generalizing it.

### M16. `--keep-open` forces `process.exit(0)` after 100 ms

`src/cli.mjs:89-92` calls `process.exit(0)` when `keepOpen` is true. Piped stdout can be
asynchronous, so `--json --keep-open` can truncate the JSON output. Use `child.unref()` (already
done at `src/auth-chrome.mjs:109`) and let the process exit naturally, or flush stdout before
exiting.

### M17. `parseArgs` silently treats unknown flags as prompt text

Unknown flags are pushed to `positional` (`src/cli.mjs:45`), so a typo such as `--jsn` becomes
part of the prompt instead of an error; there is no `--` terminator, and a missing value for
`--cookies`/`--lang` is silently ignored (`43-44`). Reject unknown `--*` tokens and support a
`--` terminator.

### M18. Requirements omit PowerShell 7 (`pwsh`)

README Requirements list Node, Chrome and Windows (`README.md:44-48`), but the shell tool
defaults to `pwsh` (`src/tools.mjs:45`), which is not installed by default on every Windows
machine (Windows PowerShell 5.1 is `powershell`). Without `pwsh`, every `shell` call fails
with a spawn error. Add PowerShell 7 to Requirements (or fall back to `powershell`/`cmd`).

---

## Info

### N1. Good baseline signals

- Tests are deterministic, fast (~360 ms) and do not contact Google.
- `node --check` passes for all 8 source files; `npm audit --omit=dev` reports 0.
- No cookies/tokens tracked; `.gagent/`, `node_modules/`, `tmp/` are ignored.
- README/docs are honest about the unofficial protocol, ToS risk and fragility
  (`README.md:37-42`, `113-117`; `docs/feasibility.md:131-148`;
  `docs/protocol.md:135-140`).
- The code is small and readable; the separation between HTTP (`ask`) and browser (`auth`)
  is clear.

### N2. No CI, lint or coverage configuration

There is no `.github/`, ESLint config, typecheck or coverage setup. For a security-sensitive
prototype, at least run `npm test` and `npm audit` in CI when the repo is hosted.

### N3. CDP calls have no timeout; the agent has no rate limiting

`CdpClient.call` waits forever for a response (`src/cdp.mjs:23-27`), so a hung Chrome can hang
`auth`. The agent performs two Google requests per step (`src/google.mjs:55-88`) with no delay
or backoff; six steps can issue up to 12 requests in a few seconds (`src/agent.mjs:77-113`).
Both are listed as roadmap items (`docs/architecture.md:99-106`); add per-call timeouts and a
small inter-step delay/backoff before daily use.

### N4. Live-flow claims are not independently verified in this review

`auth`/`ask` were not executed (no cookies; avoids contacting Google). The "works" claims in
README/feasibility rely on the author's manual run and are not covered by a recorded fixture.
When adding fixtures, sanitize cookies, `reqpld`, prompts and personal data.

---

## Prioritized fix list

**P0 — before any use with real data**

1. B1: gate/jail `read_file`/`list_dir`, cap file size, confirm before sending file content.
2. B2: implement cookie scoping and same-origin redirects; never send the jar cross-host.
3. B3: remove `cmd.exe` from `open_url`, validate URLs, gate it with `--yes`, add quoting tests.

**P1 — before calling it a usable local agent**

4. I4: redact tokens/prompt from error details and redirect errors.
5. I1–I3: clamp timeouts, kill the process tree, stop killing on output overflow, cap stderr.
6. I7: add an audit log and redaction for logs/prompts/`--json`.
7. I5: cookie export allowlist, owner-only permissions, explicit "do not sign in" warning.
8. I10: regression tests for HTTP/cookies/redirects, tools, agent loop, CLI and negative cases.
9. I11: delimit untrusted tool output and re-assert the system policy after each result.

**P2 — correctness/docs/hygiene**

10. M1/M2/M18/M3/M4: fix the cookie count, headless flag, `pwsh` requirement, `--help` and
    JSON error contract.
11. M12–M14: regenerate the lockfile, add `.env*`/`*.har`/`*.bak` ignores, add LICENSE.
12. M5–M8: harden entity/token parsing, gate the parser on real `aimfl` nodes, byte-based
    truncation.
13. M9–M11/M16/M17: agent-loop and CLI edge cases, auth lifecycle, `open_url` error handling.
14. I6/I8/I9: workspace jail/allowlist, HTTP/read size caps, auth cleanup/port.
15. N3: CDP timeouts and request pacing.

---

*Reviewed against `77205b2b1eaa10e1209585c96b7f3c80d77d1cf2`. The worktree
`C:\0project\lv24-google-agent\tmp\review-baseline` is left in place for the parent to remove;
it is clean except for the ignored `node_modules/` installed for verification.*
