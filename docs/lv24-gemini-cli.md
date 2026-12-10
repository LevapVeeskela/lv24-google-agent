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

## Limitations

- Tool calls are emulated through JSON prompts; a malformed JSON answer falls
  back to text. Validate tool names/args.
- The CLI's 30 KB system prompt and 15 tool schemas are compacted by the
  gateway; the web app input limit and tool-result size are the practical
  boundaries.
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
main/bin/lv24-gemini.mjs  local launcher
main/bin/gemini.cmd       bridge PATH shim
main/docs/lv24-gemini-cli.md
```
