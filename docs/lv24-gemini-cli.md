# lv24-gemini-cli — Gemini CLI submodule + Gemini web backend

Status: working local shell (text, tool loop, swarm, skills, MCP); global
`lv24-gemini`/`gemini`; remote bridge wiring documented.

## What it is

- `gemini-cli/` — git submodule pinned to the official open-source
  `google-gemini/gemini-cli` (Apache-2.0, upstream commit `35ffa2f5c`,
  `0.75.0-nightly.20261208`). The original TUI, tools, MCP, skills and
  approval system are kept.
- `gateway/server.mjs` — local Gemini-API-compatible gateway. It forwards the
  full `systemInstruction`, the ordered transcript (`text`, `functionCall`,
  `functionResponse`) and every tool schema to our signed-in Gemini web app
  through `src/gemini.mjs` (model Neon by default), parses one or more JSON
  tool calls per turn (with an escaping repair), emits them as standard
  `functionCall` parts, and answers JSON-schema classifier calls locally.
- `bin/lv24-gemini.mjs` — launcher: syncs the LV24 profile, starts or reuses
  the gateway, isolates `GEMINI_CLI_HOME`, selects GATEWAY auth and spawns the
  vendored CLI.
- `bin/gemini.cmd` — Windows shim for the Desktop Commander bridge.

Why: Google stopped serving consumer Gemini CLI accounts on 2026-06-18.
The upstream harness is still active for Code Assist Enterprise / paid API /
Vertex, but a Pro/Ultra account can use this fork through the Gemini web app.

## Local usage

The launcher is installed globally as `lv24-gemini` (`npm link` in this repo).
The global `gemini` shims were also repointed to it on 2026-12-10; the original
official 0.72.0 shims are backed up in
`C:\0project\lv24-google-agent\backups\global-gemini-shims-2026-12-10`.

```powershell
cd C:\0project\lv24-google-agent\main

# one-time build (already done in this workspace)
npm run gemini-cli:install
npm run gemini-cli:build

# interactive autonomous TUI from any directory (defaults: --approval-mode yolo, model lv24-neon)
lv24-gemini

# resume a named chat session and pin an lv24-RDC fallback device
lv24-gemini --session sprint-1 --device Home

# diagnostics and background gateway lifecycle
lv24-gemini doctor [--json]
lv24-gemini gateway start | status | restart | stop | logs [-n 40] [--json]
lv24-gemini sessions [list | delete <id> | clear] [--json]
lv24-gemini autopilot [start] --tasks tasks.md [--interval 15m] [--report out.md]
lv24-gemini autopilot status | logs [-n 40] | stop [--json]
lv24-gemini help

# read-only headless run
lv24-gemini -p "Summarize this repo" --output-format text --approval-mode plan

# stream-json (the bridge format)
lv24-gemini -p "List the files in src" --output-format stream-json --approval-mode plan --skip-trust

# equivalent explicit launcher
node bin\lv24-gemini.mjs --skip-trust
```

A second launcher reuses an already running gateway on `127.0.0.1:9778` instead
of spawning a conflicting one; only the launcher that started the gateway stops
it. Exiting that launcher also stops the gateway for sibling CLIs, and the next
launch spawns a new one, so the shared queue lasts only while the owning
launcher runs. If the port is held by a foreign (non-LV24) service, the
launcher exits 1 instead of spawning; if the port is open but
`/v1beta/models` does not answer within about a second, it exits 1 with
`gateway on port <n> is unresponsive; check .gagent/gemini-gateway.log`. The
gateway-reuse smoke is `npm run smoke:launcher` (a second launcher reuses the
running gateway and stdout stays clean) or `node scripts/launcher-smoke.mjs
--race` (two launchers start together; both exit 0 and exactly one gateway
serves the port). The first
request opens the signed-in Chrome profile
`.gagent/gemini-profile` (port 9666). The gateway log is
`.gagent/gemini-gateway.log`.

By default the launcher starts in full autonomous mode (`--approval-mode yolo`,
override via `LV24_GEMINI_APPROVAL_MODE=plan|auto_edit|default|off` or an
explicit CLI flag), disables folder-trust downgrades, marks all profile MCP
servers trusted, and installs `policies/lv24-autonomous.toml` so main and swarm
subagents run without prompts. Use `--approval-mode plan` for read-only work.

## Models and thinking

The CLI sends the selected model in the request path
(`/models/<name>:generateContent`); the gateway maps it to a Gemini web model.
The profile sets default `model.name = "lv24-neon"`, enables
`experimental.dynamicModelConfiguration`, keeps only the three working web
models visible in `/model` (`lv24-auto`, `lv24-hydrogen`, `lv24-neon`), and
hides upstream `gemini-*` / `gemma-*` entries without modifying vendored CLI.

| CLI model | Web model | Notes |
| --- | --- | --- |
| `lv24-auto` | Auto | adaptive; the web app picks per prompt |
| `lv24-hydrogen` | Hydrogen | fast, everyday work |
| `lv24-neon` | Neon | deeper analysis; the default |
| `lv24-flash` | Flash-Lite | hidden from `/model`; account-dependent |
| `gemini-*-pro` | Neon | legacy Gemini name |
| `gemini-*-flash` | Hydrogen | legacy Gemini name |
| `gemini-*-flash-lite` | Hydrogen | mapped to Hydrogen (normal web UI has no Flash-Lite) |
| unknown legacy name | default | falls back to `LV24_GATEWAY_MODEL` or Neon |
| `lv24-carbon`, `*ultra*`, `*carbon*` | — | rejected (Ultra/Carbon locked) |
| unknown `lv24-*` | — | rejected (400) |

```powershell
# TUI: pick from the list or set explicitly
/model
/model set lv24-neon

# headless
lv24-gemini -p "Summarize this repo" --model lv24-neon --approval-mode plan --skip-trust
```

Precedence: explicit request model > `LV24_GATEWAY_MODEL` (only when you set it;
the launcher no longer injects it) > `thinkingLevel` (`HIGH` -> Neon,
`LOW`/`MEDIUM` -> Hydrogen) > default `neon`. An explicit model wins. The CLI's
default `gemini-2.5-pro` is a legacy name and maps to Neon, so no `--model` is
required for normal use.

`LV24_GATEWAY_MODEL` is read by the gateway process that owns port 9778. A
launcher that reuses an already running gateway cannot change its model: the
value is ignored and the launcher logs a warning. Set the variable before the
first launch or pass `--model` per run.

Thinking: when no explicit model is requested, `thinkingLevel: HIGH` maps to
Neon and `LOW`/`MEDIUM` to Hydrogen. This is a model proxy, not real reasoning
control: the normal Gemini web app has no low/medium/high switch, and Glic
reasoning levels remain unsupported.

## Chat continuity and parallel tab pool

The gateway keeps one Gemini web chat per conversation: one for the main
`lv24-gemini` session and one per subagent task (keyed by system prefix + all
non-empty parts of the first user message). Follow-up turns continue in the same
chat with a 100K-char delta budget (`planDeltaPrompt`). Pass `--session <id>`
(or `LV24_GEMINI_SESSION`) to resume a chat across restarts; `chatStore` is
persisted atomically to `.gagent/chat-store.json` (disable via
`LV24_GATEWAY_CHAT_STORE_FILE=off`).

`gateway/tab-pool.mjs` keeps a bounded pool of 1..4 Chrome tabs (default
`LV24_GATEWAY_TABS=3`) with `conversationKey -> tab` affinity: foreground UI
steps run under a short lock while answer polling runs in parallel across tabs.
`GET /health` exposes live PID, tabs, queue depth, active requests and chat
count, and the pool auto-recovers if a CDP WebSocket drops.

## Remote / web via Desktop Commander MCP

The existing `lv24-desktop-commander-mcp` bridge already has a **Gemini CLI
adapter** and exposes it to web AI clients at `https://mcp.lv24.by/mcp`
(OAuth 2.1, per-device/root grants, `system:exec` step-up, streaming).

The bridge runs the command `gemini` with:

```
gemini -p "<prompt>" --output-format stream-json [--approval-mode ...]
```

On this workstation the command already launches our revived shell instead of
the dead consumer CLI: the global `gemini` on `PATH` points to
`bin/lv24-gemini.mjs` (`gemini --version` prints
`0.75.0-nightly.20261208.g47337ee16`), so no extra shim is needed. Only if
`lv24-device-agent` runs with a different `PATH` (another user, service
account, container), set it up once:

1. Add `C:\0project\lv24-google-agent\main\bin` to that `PATH` (or copy
   `bin\gemini.cmd` to a directory already on it), then restart the device
   agent. Not required on the current workstation.
2. In the web AI, call the bridge tool:

```json
{
  "name": "start_agent_run",
  "arguments": {
    "deviceId": "<device>",
    "agent": "gemini",
    "prompt": "Inspect this repo and list the entrypoints",
    "permissionMode": "plan",
    "timeoutMs": 180000,
    "initialWaitMs": 1500
  }
}
```

3. Read the stream with `read_agent_stream` (normalized `thinking`, `text`,
   `tool_call`, `tool_result`, `diff` events) and stop with `stop_agent_run`.

The bridge does **not** replace the model backend: it is transport/execution.
Our launcher replaces the discontinued consumer Gemini CLI; the bridge supplies
web auth, streaming and machine access without opening local TCP ports.

### Which web client?

- ChatGPT / LV24 AI PWA: verified remote MCP clients for the bridge.
- Google Gemini web: the bridge lists Gemini as `partial` (DCR allowlisted,
  hosted click-through pending); test the connector before relying on it.
- Claude/Grok: partial per the bridge README.

If the user's Gemini web connector works, it can also call the bridge's 32
tools directly (files, diff-edit, PTY, process, 9 CLI adapters, relay). That is
computer control without the Gemini CLI harness. For the Gemini CLI UX and
coding loop, use `start_agent_run(agent: "gemini")` with our shim.

### Alternative official path

The bridge also supports `antigravity` / `agy`, the official consumer successor
to Gemini CLI. If a working consumer path is enough, `agent: "antigravity"` may
be simpler; `lv24-gemini-cli` preserves the Gemini CLI harness.

## LV24 profile (agentic)

The repository ships an agentic profile in `profiles/lv24/.gemini/`. The
launcher syncs it into the isolated `GEMINI_CLI_HOME`
(`.gagent/gemini-cli-home`) before spawning the CLI; the CLI reads its config
only from that HOME, not from `gemini-cli/.gemini`.

```
profiles/lv24/.gemini/
  settings.json     MCP servers, AGENTS.md context, subagents flag
  AGENTS.md         inline workspace-policy digest + CLI rules
  agents/*.md       subagent definitions (user scope)
  commands/*.toml   /swarm, /review and /verify commands
  policies/*.toml   lv24-autonomous.toml user-tier permissions
```

### Launcher sync

`bin/lv24-gemini.mjs` runs the sync on every start, before the gateway:

- `settings.json` is merged: existing keys (gateway auth, local tweaks) win;
  the profile adds `context`, `agents` and `experimental`. `mcpServers` is
  profile-owned, so a server removed from the profile is removed from the HOME
  too instead of lingering. Re-running never duplicates or overwrites auth.
- `AGENTS.md` is copied to the profile HOME.
- `agents/` and `commands/` are copied when present, overwriting same-named
  files only; unrelated user files stay.

`LV24_GEMINI_SYNC_ONLY=1 node bin\lv24-gemini.mjs` performs just the sync and
exits, useful for checks.

The profile carries the policy inline as a ~4 KB digest plus a pointer to
`C:/0project/AGENTS.md`; it does not import the 77 KB workspace policy, so the
prompt budget stays usable.

### MCP servers

| Alias | Command | Scoped tools |
| --- | --- | --- |
| `brain` | `C:/0project/lv24-brain/main/bin/brain.exe mcp --config C:/0project/lv24-brain-data/brain.yaml` | 10: open, search, state, note, decision, attempt, handoff, context, catchup, session |
| `engram` | `C:/Users/Veeskela/.local/bin/engram.exe mcp --tools=agent` | 5: mem_save, mem_search, mem_context, mem_get_observation, mem_current_project |
| `context7` | `C:/nvm4w/nodejs/node.exe C:/Users/Veeskela/AppData/Local/npm-cache/_npx/eea2bd7412d4593b/node_modules/@upstash/context7-mcp/dist/index.js` | 2: resolve-library-id, query-docs |
| `codegraph` | `node C:/nvm4w/nodejs/node_modules/@colbymchenry/codegraph/npm-shim.js serve --mcp` | 1: codegraph_explore |
| `lv24-rdc` | `https://mcp.lv24.by/mcp` (Streamable HTTP, OAuth) | 8: list_devices, list_roots, list_files, read_text, search_text, execute_command, edit_block, apply_edit |

Every server is trusted and scoped by an `includeTools` allowlist (26 tools
total across 5 servers). `lv24-rdc` serves as an automatic fallback when a local
built-in tool fails unexpectedly and enables multi-machine work (`--device <name>`
or `LV24_RDC_DEVICE`); authenticate once with `/mcp auth lv24-rdc` (uses first-party `lv24-mcp-desktop` with baseline scopes; tick optional `system:exec`/`processes:exec` on the consent screen for remote `execute_command`).

`basic-memory` is intentionally absent: `bm.exe mcp` is broken in this
environment. It exits with
`ModuleNotFoundError: No module named 'annotated_doc'` (a typer install
mismatch). Fix on the owner side with `uv tool install --force basic-memory`
(or reinstall the uv tool), then restore the server entry. `filesystem` is also
absent: it duplicates the CLI's built-in read/write/grep tools and only adds
schema weight.

Aliases never contain underscores: the policy engine parses
`mcp_<server>_<tool>` at the first underscore.

Secrets: the profile stores commands and environment variable **names** only.
Put the name in an `env` block and let the owner set the value in the
environment or Windows Credential Manager; never commit a value. `context7`
accepts an optional `CONTEXT7_API_KEY` and works without one. If the npx cache
is cleaned, the context7 path breaks: reinstall the package or point the args
at the new `dist/index.js`.

### Skills

Link the superpowers skills once per profile HOME (Windows junctions; updates
to the source are reflected immediately):

```powershell
$env:GEMINI_CLI_HOME = "C:\0project\lv24-google-agent\main\.gagent\gemini-cli-home"
node C:\0project\lv24-google-agent\main\gemini-cli\bundle\gemini.js skills link C:\path\to\superpowers\skills --scope user --consent
node C:\0project\lv24-google-agent\main\gemini-cli\bundle\gemini.js skills list
```

Replace `C:\path\to\superpowers\skills` with the directory that contains one
folder per skill, each with a `SKILL.md`. Run the command once per directory if
the skills live apart.

### Agents and commands

`agents/*.md` (read-only explorer/reviewer/verifier, scoped implementer),
`commands/*.toml` (`/swarm`, `/review`, `/verify`) and
`policies/lv24-autonomous.toml` are implemented by the profile package;
they are discovered from the synced HOME as user-scope definitions. Check with
`/agents list` and `/commands list`.

### Limitations

- The digest is a deliberate summary; specifics live in `C:/0project/AGENTS.md`
  and must be read on demand. It is not a substitute for the full policy.
- `basic-memory` is unavailable until the uv tool is reinstalled (see above).
- The context7 command points into the npx cache; cleaning the cache breaks it
  until the package is reinstalled or the path is updated.
- Tool scoping is a hard allowlist: a useful tool that is missing from the list
  is invisible to the model, so extend `includeTools` deliberately rather than
  removing the list.
- Skills links live in the profile HOME; the launcher never rewrites them, so
  re-run the link command after moving the profile HOME.

## Limitations

- Tool calls are emulated through JSON prompts; the gateway repairs common
  escaping errors (for example Windows paths) and falls back to text for
  genuinely malformed answers. Validate names and arguments.
- The gateway forwards the full system prompt, ordered transcript and tool
  schemas with a 100K-char budget (`LV24_GATEWAY_MAX_CHARS`) on both new and
  `continue` delta turns. `TabPool` parallelizes answer polling across up to
  `LV24_GATEWAY_TABS` (default 3, max 4) Chrome tabs while serializing only
  short foreground focus/submit steps.
- Plan mode exposes only read-only built-ins plus MCP resource tools. A narrow
  MCP call needs `auto_edit` or `yolo`; keep the prompt scoped.
- Glic reasoning levels remain unavailable (normal Neon only).
- Consumer web automation is unofficial; Google ToS, CAPTCHA and rate limits
  apply. Do not send secrets or confidential code.
- Upstream remains active for enterprise; this vendored copy is pinned. Keep
  the Apache-2.0 license and `docs/GEMINI_CLI_UPSTREAM.md` attribution.
- The bridge's `system:exec` grant is powerful; use `permissionMode: "plan"`
  for reconnaissance and approve edits explicitly.

## Files

```
main/gemini-cli/          official Gemini CLI git submodule (Apache-2.0)
main/gateway/server.mjs      Gemini API gateway + /health + chat-store persistence
main/gateway/tab-pool.mjs    bounded Chrome tab pool (1..4 tabs) for parallel /swarm
main/bin/lv24-gemini.mjs     local launcher + profile sync + --session/--device
main/bin/lv24-gemini-ops.mjs       doctor, gateway & sessions helpers
main/bin/lv24-gemini-autopilot.mjs autonomous checklist/interval loop runner
main/profiles/lv24/.gemini/  agentic profile (settings, AGENTS.md, agents, commands, policies)
main/bin/gemini.cmd       bridge PATH shim
main/docs/lv24-gemini-cli.md
```

## Portable profile & quota fallback

- `LV24_GEMINI_PROFILE=default` selects `profiles/default/.gemini/` (portable open-source preset without machine-specific MCP binary paths; default remains `lv24`).
- `LV24_GATEWAY_QUOTA_FALLBACK=1` enables opt-in automatic downgrade (`neon -> hydrogen -> auto`, never `carbon`) when a web model hits a temporary quota lock.

