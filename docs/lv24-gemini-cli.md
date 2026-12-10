# lv24-gemini-cli — vendored Gemini CLI + Gemini web backend

Status: working local shell (text + tool calls), remote bridge wiring documented.

## What it is

- `gemini-cli/` — vendored copy of the official open-source
  `google-gemini/gemini-cli` (Apache-2.0, upstream commit `35ffa2f5c`,
  `0.75.0-nightly.20261208`). The original TUI, tools, MCP, skills and
  approval system are kept.
- `gateway/server.mjs` — local Gemini-API-compatible gateway. It receives the
  CLI's `generateContent` / `streamGenerateContent` requests and calls our
  signed-in Gemini web app through `src/gemini.mjs` (model Neon by default).
  It also emulates tool calls: the web model returns JSON
  `{"tool":"...","args":{...}}`, the gateway converts it into a standard
  `functionCall`, and the official CLI executes the tool.
- `bin/lv24-gemini.mjs` — launcher: starts the gateway, isolates
  `GEMINI_CLI_HOME`, selects GATEWAY auth and spawns the vendored CLI.
- `bin/gemini.cmd` — Windows shim for the Desktop Commander bridge.

Why: Google stopped serving consumer Gemini CLI accounts on 2026-06-18.
The upstream harness is still active for Code Assist Enterprise / paid API /
Vertex, but a Pro/Ultra account can use this fork through the Gemini web app.

## Local usage

```powershell
cd C:\0project\lv24-google-agent\main

# one-time build (already done in this workspace)
npm run gemini-cli:install
npm run gemini-cli:build

# headless
node bin\lv24-gemini.mjs -p "Summarize this repo" --output-format text --approval-mode plan --skip-trust

# stream-json (the bridge format)
node bin\lv24-gemini.mjs -p "List the files in src" --output-format stream-json --approval-mode plan --skip-trust

# interactive TUI
node bin\lv24-gemini.mjs --skip-trust
```

The first request opens the signed-in Chrome profile
`.gagent/gemini-profile` (port 9666). The gateway log is
`.gagent/gemini-gateway.log`.

Approval modes are the official ones: `plan` (read-only), `auto_edit`
(auto-approve edits), `yolo` (all tools; use only in an isolated workspace).

## Remote / web via Desktop Commander MCP

The existing `lv24-desktop-commander-mcp` bridge already has a **Gemini CLI
adapter** and exposes it to web AI clients at `https://mcp.lv24.by/mcp`
(OAuth 2.1, per-device/root grants, `system:exec` step-up, streaming).

The bridge runs the command `gemini` with:

```
gemini -p "<prompt>" --output-format stream-json [--approval-mode ...]
```

To make that command launch our revived shell instead of the dead consumer
CLI:

1. Add `C:\0project\lv24-google-agent\main\bin` to the `PATH` used by
   `lv24-device-agent` (or copy `bin\gemini.cmd` to a directory already on
   that PATH), then restart the device agent.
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
  commands/*.toml   /swarm and /review commands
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

Every server has an `includeTools` allowlist; the four servers expose 18 tools
instead of the servers' full 47 (brain 21, engram 23, context7 2, codegraph 1).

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

`agents/*.md` (read-only explorer/reviewer/verifier, scoped implementer) and
`commands/*.toml` (`/swarm`, `/review`) are implemented by the profile package;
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
  schemas with a 100K-char budget (`LV24_GATEWAY_MAX_CHARS`). Long prompts
  reduce JSON reliability. One Chrome tab serializes model turns, so swarm
  workers overlap tool work but queue their model calls.
- Plan mode exposes only read-only built-ins plus MCP resource tools. A narrow
  MCP call needs `auto_edit` or `yolo`; keep the prompt scoped.
- Glic reasoning levels remain unavailable (normal Neon only).
- Consumer web automation is unofficial; Google ToS, CAPTCHA and rate limits
  apply. Do not send secrets or confidential code.
- Upstream remains active for enterprise; this vendored copy is pinned. Keep
  the Apache-2.0 license and `gemini-cli/UPSTREAM.md` attribution.
- The bridge's `system:exec` grant is powerful; use `permissionMode: "plan"`
  for reconnaissance and approve edits explicitly.

## Files

```
main/gemini-cli/          vendored official CLI (Apache-2.0)
main/gateway/server.mjs   Gemini API gateway + tool-call emulation
main/bin/lv24-gemini.mjs  local launcher + profile sync
main/profiles/lv24/.gemini/  agentic profile (settings, AGENTS.md, agents, commands)
main/bin/gemini.cmd       bridge PATH shim
main/docs/lv24-gemini-cli.md
```
