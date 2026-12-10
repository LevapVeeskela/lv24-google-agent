# Swarm report — lv24-google-agent

**Date:** 2026-12-10 · **Repo:** `lv24-google-agent/main` · **Snapshot:** last committed `master` at `69c6539` (241/241); the working tree adds the submit fix and reaches **248/248**.
The submit fix is included in this change (`src/gemini.mjs`, `test/gemini.test.mjs`); `docs/gemini-submit-review.md` and this report are new. The temporary debug script was removed. No live Google/Gemini request was made for this report itself; the submit fix's one live smoke is recorded below.

## 1. What was run

### 1.1 Baseline

`77205b2` — initial test bench: 17 files, 1,695 insertions, 8 source modules, one test file, 9/9 tests. An independent read-only review (A7) ran in a detached worktree at this commit and wrote `docs/review.md`.

### 1.2 AI Mode wave — seven packages on one tree

| ID | Package | File zone |
|---|---|---|
| A1 | Follow-up/chat protocol | `docs/protocol-followups.md`, `src/session.mjs`, `test/session.test.mjs` |
| A2 | Browser fallback | `src/browser.mjs`, `test/browser.test.mjs` |
| A3 | Agent/tools hardening | `src/tools.mjs`, `src/agent.mjs`, `src/auth-chrome.mjs`, tests |
| A4 | HTML answer parser | `src/html.mjs`, `test/html.test.mjs`, parser fixtures |
| A5 | CLI + stateful chat | `src/cli.mjs`, `src/chat.mjs`, `test/chat.test.mjs` |
| A6 | HTTP transport/tests | `src/http.mjs`, `test/http.test.mjs` |
| A7 | Independent baseline review | `docs/review.md` only |

All packages landed in `608eb65`: 46 files, +8,329/−277, 178 tests. A7 reviewed `77205b2` in isolation and excluded parallel uncommitted changes in `main` (`docs/review.md:9-12`).

### 1.3 Gemini phase

- `db2efb2` — backend (G1) and CLI integration (G2) landed together: 8 files, +3,347/−15, 213 tests. `src/gemini.mjs` +2,379 lines, `src/cli.mjs` +303, `test/gemini.test.mjs` +518, `test/gemini-cli.test.mjs` +113.
- `69c6539` — follow-ups (G3): signed-in normal web app, Glic reasoning diagnostics and guards; 8 files, +1,780/−168, 241 tests.

### 1.4 Current wave — three packages

- **C1 submit fix** — `src/gemini.mjs` submit/composer path and `test/gemini.test.mjs`; completed in this change. Root cause: the launched path reused a hidden restored `about:blank` target and never activated it. Fix: always `createTarget`, `Page.bringToFront` + browser `Target.activateTarget`, visibility/focus checks, composer readiness, trusted `Input.dispatchMouseEvent` on the send button, Enter with `text:"\r"`, and richer non-prompt diagnostics. 50/50 Gemini tests; full suite 248/248; live default-profile ask answered "работает" in 9.8 s.
- **C2 independent review** — read-only; wrote `docs/gemini-submit-review.md` (368 lines) against `69c6539`, using existing captures and a read-only CDP inspection, with no live prompt. It treated C1’s then-4-line patch as unverified. Findings: H1 (leading) a launched browser reuses a background restored `about:blank` target that is never activated; H2 the Send fallback uses a broad selector and an untrusted synthetic `el.click()`; H3 the Enter payload lacks `text`/`unmodifiedText`. It recommends activation before typing, exact selectors plus a trusted mouse click, richer error payloads and fake-CDP tests.
- **C3 this report** — owns only `docs/swarm-report.md`.

Labels A1–A7, G1–G3, C1–C3 are report-local package identifiers.

## 2. Evidence

### 2.1 Commits and tests

| Commit | Time (+03) | Scope | Files | Lines | Tests |
|---|---|---|---:|---:|---:|
| `77205b2` | 01:48 | initial test bench | 17 | +1,695 | 9 |
| `608eb65` | 02:42 | AI Mode wave | 46 | +8,329/−277 | 178 |
| `db2efb2` | 03:10 | Gemini backend + CLI | 8 | +3,347/−15 | 213 |
| `69c6539` | 10:39 | Gemini follow-ups | 8 | +1,780/−168 | 241 |

Per-file counts at `69c6539`: agent 28, auth 8, browser 20, chat 33, gemini-cli 20, gemini 43, html 34, http 38, session 17. The seven AI Mode files sum to 178 (matching `608eb65`); the two Gemini files add 63.

### 2.2 Live proofs recorded in the repo

- **Browserless `ask`:** 444,281-byte page → 121,265-byte `folwr` fragment, answer “Париж”; repeated on a second prompt. Status records 1.4–2.4 s; one measured run in `docs/feasibility.md` took 3,075 ms.
- **Stateful `chat`:** `folif` turn 1 “Четыре.” (129,700 bytes), turn 2 “Двенадцать.” (129,642 bytes) — server context, not prompt replay.
- **Browser fallback:** `ask --browser` drove Chrome over CDP, extracted full `aimc` answers, redacted URLs in errors.
- **Gemini ask/code:** signed-in normal web app exposed Auto, 4 Hydrogen and 4 Neon (Carbon locked, Ultra); `askGemini(model: neon)` answered; `gemini code --model neon` called `read_file`, read `package.json` and answered name/version. After the submit fix, the default port-9666 profile answered "работает" in 9.8 s.
- **Glic limit:** menu/reasoning levels parse with `X-Glic`, but chat needs the side-panel webview; the dedicated 9555 profile’s `chrome://glic` fails (managed profile/sync), so reasoning is unusable. Headless Chrome was bot-blocked; visible Chrome works.

### 2.3 Review findings and fixes

`docs/review.md` recorded 3 blockers, 11 important, 18 minor and 4 info findings against `77205b2`. Fixes verified in the tree:

| Finding | Fix |
|---|---|
| B1 read/list exfiltration | workspace jail with realpath, 2 MB read cap (`src/tools.mjs`) |
| B2 cookie leak across redirects | domain/path/secure/expiry scoping, redacted URLs (`src/http.mjs`) |
| B3 `open_url` `cmd.exe` injection | argv-only `rundll32`/`open`/`xdg-open`, URL validation, `--yes` |
| I1–I3 process control | 1,000–120,000 ms clamp, `taskkill /T /F`, truncated streams |
| I4 token/prompt leak | `redactUrl` in `src/http.mjs` and `src/cli.mjs` |
| I5 account cookies | account-cookie drop, `0600` cookie file (`src/auth-chrome.mjs`) |
| I7 audit/redaction | JSONL audit log, `redactSecrets`/`redactDeep` (`src/tools.mjs`) |
| I8/I9 size and lifecycle | 2 MB read cap; `started` tracking and `finally` cleanup |
| I10 narrow tests | 9 → 178 → 241 tests, one suite per zone |

Residual: `read_file`/`list_dir` still work without `--yes` (jailed and capped, but no separate read confirmation); `open_url` is gated by `--yes`/`--allow-open` but has no per-call confirmation, and the destructive-command blocklist applies to `shell` (I6); no untrusted-content delimiter was found in `src/agent.mjs` (I11); no second full review of the fixed tree (`docs/status.md:44-45`).

## 3. File ownership strategy

- **Disjoint zones:** each package owned one source module (or a small group) and its test file; parser fixtures belonged to A4, session/chat tests to A1/A5. This kept `608eb65` mergeable across 46 files.
- **Review isolation:** A7 worked in a detached worktree at `77205b2` and did not review `main`’s parallel changes. C2 stayed read-only but reviewed the live tree and explicitly excluded C1’s in-progress patch.
- **Parent integration:** all four commits are authored by one owner; agents did not commit. Current uncommitted work (C1) is left for the parent.
- **Shared files:** `src/cli.mjs` passed from A5 to G2/G3; `docs/status.md`, `README.md`, `docs/feasibility.md`, `docs/protocol.md`, `package.json` and the lockfile are shared and were changed sequentially, not concurrently.
- **Test caveat:** tests are per-zone, but `npm test` is one global suite; fixtures are shared and there is no per-package CI. In a shared tree a run cannot be attributed to one package.

## 4. What worked, what did not

**Worked**

- Seven packages produced one coherent, green commit (178 tests) with docs updated in the same change.
- The baseline review found real blockers before feature work continued; the fixes are in code and covered by tests.
- Disjoint modules limited conflicts; the Gemini backend/CLI split also landed cleanly in one commit (213 tests).
- Protocol research was reusable: `docs/protocol-followups.md` drove the session/chat implementation and its 17+33 tests.
- The current review produced concrete, testable hypotheses (H1–H3) with no live prompt and no code edits.

**Did not work**

- **Shared working tree:** packages edited the same checkout, so mid-wave test runs could see other packages’ half-finished edits; intermittent red runs were not attributable. Only final green states survive in history.
- **Live Google budget:** follow-up research used 8 HTTP requests in under 5 minutes, sequential and ≥3 s apart; two protocol variants stayed untested when the budget ran out. Two live agents cannot share this safely.
- **Cross-visibility:** implementers saw each other’s changes; only A7 escaped via a detached worktree. C2 reviewed while C1 edited the same file and had to exclude the unverified patch.
- **Parent verification gap:** the review covers `77205b2`, not the fixed tree; `docs/status.md` still asks for a second review. Test counts are only trustworthy at committed checkpoints (178 → 213 → 241).

## 5. Recommendations

1. **2–4 implementation agents per wave.** Seven is workable for read-only research or truly disjoint modules, not for one shared feature tree.
2. **Worktrees/branches for risky or cross-cutting work.** Reviewers stay at a fixed commit; implementers merge through the parent.
3. **One live-API agent at a time.** Serialize Google/Gemini sessions; other packages use fixtures. Never share a cookie jar or live budget.
4. **Structured output per agent:** owned files, tests run, commands, findings, open questions, and an explicit “no commits” rule.
5. **Parent full-suite gate before every commit:** `npm test`, `node --check`, live smoke only when the live path changed, and a fresh review after blocker fixes.
6. **Single writer for shared files** (`src/cli.mjs`, `docs/status.md`, `README.md`, manifests) per wave.

## 6. Status table

| Package | Agent | Files | Result |
|---|---|---|---|
| Follow-up/session protocol | A1 | `docs/protocol-followups.md`, `src/session.mjs`, `test/session` | 17/17; `folif` context proven |
| Browser fallback | A2 | `src/browser.mjs`, `test/browser` | 20/20; CDP ask works |
| Agent/tools hardening | A3 | `src/tools.mjs`, `src/agent.mjs`, `src/auth-chrome.mjs`, tests | 36/36; B1/B3 + most P1s |
| HTML parser | A4 | `src/html.mjs`, `test/html`, 18 fixtures | 34/34; full `aimc` text |
| CLI + stateful chat | A5 | `src/cli.mjs`, `src/chat.mjs`, `test/chat` | 33/33; chat, doctor, JSON errors |
| HTTP transport/tests | A6 | `src/http.mjs`, `test/http` | 38/38; scoping, redaction |
| Baseline review | A7 | `docs/review.md` | 3 blockers / 11 important / 18 minor / 4 info |
| Gemini backend | G1 | `src/gemini.mjs`, `test/gemini` | 213 total at `db2efb2`; anonymous Auto |
| Gemini CLI | G2 | `src/cli.mjs`, `test/gemini-cli` | 20 tests; auth/models/ask/code |
| Gemini follow-ups | G3 | `src/gemini.mjs`, `src/cli.mjs`, tests, docs | 241 total; Neon ask + `read_file` proof |
| Submit fix | C1 | `src/gemini.mjs`, `test/gemini.test.mjs` | fixed; 50/50 Gemini tests; 248 total; live default ask "работает" |
| Independent review (current) | C2 | `docs/gemini-submit-review.md` | 368 lines; H1–H6, no live prompt |
| This report | C3 | `docs/swarm-report.md` | this file |

## 7. Verdict: is a swarm possible?

**Yes, with limits.** Module work, fixture tests and documentation research parallelize well; the repo shows a 7-package wave integrating into a green 178-test commit. Live protocol work does not parallelize: one cookie jar, one live budget, sequential requests. Shared files and security review need a single writer or a fixed-commit worktree.

Practical ceiling for implementation on this repo: **2–4 concurrent agents**, with worktrees for risky packages and a parent-owned full-suite gate. Seven agents only if at least five are read-only (review, research, inventories).
