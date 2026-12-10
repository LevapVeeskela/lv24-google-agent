# LV24 Gemini CLI: agentic profile, faithful gateway, swarm

- **Date:** 2026-12-10
- **Repo:** `C:\0project\lv24-google-agent\main`
- **Status:** implemented 2026-12-10; see `docs/status.md` for live proof and gaps
- **Scope owner:** LV24 personal projects; do not modify `C:\0project\lv24-desktop-commander-mcp`

## Intent

Make `lv24-gemini` a real working harness for LV24 agentic development, not a chat toy:

- our instructions (`C:\0project\AGENTS.md`) and superpowers skills;
- our MCP tools (brain, basic-memory, engram, context7, filesystem, codegraph);
- native subagents with isolated contexts;
- swarm fan-out: parent splits work into disjoint packages, runs N workers, reviews and merges.

The model stays the signed-in Gemini web app reached through the local gateway.

## Why now

- Consumer Gemini CLI access ended 2026-06-18; the vendored official CLI (Apache-2.0, `35ffa2f5c`) is the only way to keep that harness.
- The vendored CLI already has native skills, subagents, MCP, commands and a parallel scheduler.
- Our gateway is lossy: it drops `systemInstruction`, drops text over 8000 chars, flattens tool schemas, emits at most one function call per turn and serializes everything through one tab. With that gateway, skills, subagents and swarm are decorative.

## Goals

1. Gateway v2: faithful system prompt, ordered transcript, full tool declarations, 1..N tool calls per turn, local classifier answers.
2. LV24 profile: settings + MCP servers, `AGENTS.md` context, subagent definitions, `/swarm` and `/review` commands.
3. Superpowers skills linked into the CLI profile.
4. Swarm contract: same-turn fan-out, disjoint file zones, isolated contexts, parent review/merge.
5. Tests + live read-only swarm smoke.

## Non-goals

- No changes to `lv24-desktop-commander-mcp`.
- No Glic reasoning.
- No true parallel model calls in v1: one Chrome tab, FIFO queue. Tab pool is a later optimization.
- No new MCP servers and no new secrets in the repo.
- Workers do not commit; the parent integrates.
- No multi-process worktree swarm in v1 (deferred; native subagents first).

## Constraints

- Gemini web input is finite. AI Mode documents an 8192-char textarea; the normal Gemini composer cap must be measured. Budget the serialized prompt (~100k chars) with deterministic degradation.
- One Chrome profile and one tab; requests are serialized, timeout 180 s.
- Tool calling is emulated through JSON; the model can ignore the contract, so the parser must be strict and fall back to text.
- Windows: superpowers `.sh` helpers need equivalents; KES may block `npx`/`docker`, prefer absolute paths.
- Secrets: profile stores env names/headers only; values come from the environment or Windows Credential Manager.
- Web history must not contaminate requests: replay the transcript into a fresh chat per request.

## Approaches considered

- **A. Config only** (native skills/MCP/agents, gateway untouched): fastest, but the system prompt, history and tool schemas never reach the model; skills/subagents/swarm would not actually work. Rejected.
- **B. Faithful gateway + LV24 profile + native subagents/swarm** (chosen): moderate work, makes native features real. Single-tab serialization is acceptable for v1 because tool work still overlaps; only model turns queue.
- **C. B + tab pool / process-level worktree swarm**: real parallelism but more code, more CAPTCHA/rate-limit exposure and multi-tab state. Deferred.

## Design

### 1. Gateway v2 (`gateway/server.mjs`)

- Serialize one prompt:
  - `<system>` — `body.systemInstruction` verbatim;
  - `<transcript>` — every `contents[]` entry in order: `USER`, `MODEL` text, `CALL name args`, `RESULT name id response`;
  - `<tools>` — full `functionDeclarations` with `parametersJsonSchema` and descriptions.
- Output contract sent to the web model:
  - one or more calls: `{"tool_calls":[{"name":"...","args":{...}}]}`;
  - done: `{"final":"..."}`;
  - legacy `{"tool":...,"args":...}` accepted.
- Parser accepts a JSON array, JSONL, several brace-balanced objects, or fenced JSON; validates names against declarations; unknown tool or malformed JSON becomes text.
- Emit N `functionCall` parts with stable ids (`call_0..`) in one candidate/SSE event so the CLI scheduler batches them in parallel.
- JSON-schema classifier calls are answered locally from `responseJsonSchema` (never hit the web); `complexity_score` preserved.
- Start a new Gemini chat per request (stateless replay), so subagent contexts never mix.
- Prompt budget (`LV24_GATEWAY_MAX_CHARS`, default 100000) with degradation order: oldest tool results -> oldest turns -> tool descriptions; the system block is never cut.
- Keep the FIFO queue and single tab; log request bytes, prompt bytes and parsed call count.

### 2. LV24 profile

Canonical files in the repo, synced by the launcher:

```
main/profiles/lv24/.gemini/
  settings.json      # mcpServers, context.fileName, agents, experimental flags
  AGENTS.md          # @C:/0project/AGENTS.md import + LV24 swarm rules
  commands/swarm.toml
  commands/review.toml
  agents/lv24-explorer.md      # read-only tools
  agents/lv24-reviewer.md      # read-only tools
  agents/lv24-verifier.md      # read-only tools
  agents/lv24-implementer.md   # scoped write tools
```

- `bin/lv24-gemini.mjs` copies/syncs `profiles/lv24/.gemini` into `GEMINI_CLI_HOME/.gemini` before spawn, without overwriting auth settings.
- `settings.json` MCP servers: `brain`, `engram`, `context7`, `codegraph` (absolute commands; env names only) with `includeTools` allowlists so full schemas stay in budget. `filesystem` is intentionally absent: the CLI's built-in read/write/grep tools already cover it, and every extra server adds tools to every prompt. `basic-memory` is dropped for now: the installed `bm.exe` fails with `ModuleNotFoundError: No module named 'annotated_doc'` (typer mismatch); reinstall it with the owner's approval before re-adding.
- `context.fileName: ["AGENTS.md"]`; the profile `AGENTS.md` carries a compact workspace-policy digest (<= 6 KB) and a pointer to `C:/0project/AGENTS.md` for on-demand reads. The 77 KB policy is not imported: imports are restricted to the nearest `.git` root, and the full policy would dominate the web prompt.
- Skills: `gemini skills link <superpowers>\skills --scope user` against the profile home (Windows junctions), documented as a setup step.
- `/swarm`: orchestrator prompt with explicit same-turn fan-out, 2..N packages, disjoint zones, no commits, compressed reports, parent review/merge.
- `/review`: read-only skeptical review of a diff/file list with severity output.

### 3. Swarm contract

- Parent splits work into 2..N packages with disjoint file ownership.
- Parent calls the agent tool once per package **in the same response turn** so the scheduler runs them in parallel.
- Each worker: narrow scope, no commits, no `mem_save`, compressed report (paths, changes, evidence, risks).
- Parent reviews every report, merges, runs tests/lint/typecheck, reports per-package outcome and blockers.
- Subagents cannot spawn subagents (CLI recursion guard), so the parent is always the orchestrator.

### 4. Verification

- Gateway unit tests: system prompt fidelity, transcript order, multi-call parsing, response ids, classifier, malformed fallback, SSE framing, queue, budget degradation.
- Profile checks: `lv24-gemini --help`, `gemini skills list`, MCP connect, `/commands list`, `/agents`.
- Live read-only swarm: two subagents in one turn; verify parallel start timestamps and isolated reports.
- Root `npm test` stays green.

## Packages

**Wave 1 (parallel, disjoint zones):**

- **P1 — gateway v2** (`gateway/server.mjs`, `test/gateway.test.mjs`): faithful serialization, multi-call, classifier, budget, tests.
- **P2 — LV24 profile** (`profiles/lv24/**`, `bin/lv24-gemini.mjs`, `docs/lv24-gemini-cli.md`, `README.md`): settings/MCP, AGENTS.md, agents, commands, skills link instructions, launcher sync.

**Wave 2 (after P1+P2):**

- **P3 — live swarm verification** (read-only, report only): profile checks, 2-subagent fan-out, measured prompt cap, findings.
- **P4 — fixes and integration** (parent + follow-ups): apply findings, final tests, commit.

## Open questions

- Measured cap of the normal Gemini composer: a DOM probe inserted 308000 chars without truncation (no send). The gateway budget stays at 100000 chars; live send behavior is checked in wave 2. The 8192-char limit applies to AI Mode, not this composer.
- Whether the web model reliably emits multi-call JSON. If not, P3 records it and wave 3 adds a process-level swarm or a deterministic fan-out helper.

## Risks

- Web automation is unofficial: ToS, CAPTCHA and rate limits apply; no secrets/confidential code.
- A 30 KB system prompt plus history may be truncated by the web composer; degradation keeps the system block and drops old results first.
- Function-call JSON reliability drops with long prompts; the parser is strict and the fallback is plain text.
- Single-tab queue makes swarm latency additive at model turns; tool work still overlaps.
- MCP servers add many tools; schema budget and policy rules must stay under control.
