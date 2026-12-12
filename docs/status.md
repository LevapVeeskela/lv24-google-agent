# Status — lv24-google-agent

Updated: 2026-12-12  
Release: `v0.1.1` (public GitHub repo, `gemini-cli` submodule, GitHub Actions CI, portable `default` profile, TabPool, quota fallback, ops & background autopilot).

## LV24 Gemini CLI (submodule) + agentic profile

| Area | Status | Evidence |
|---|---|---|
| Gemini CLI submodule | ✅ built | `gemini-cli/` (Apache-2.0, upstream `35ffa2f5c`), unchanged by our profile/gateway changes |
| Gateway v2 + TabPool | ✅ verified | fenced `json` output contract, 100K budget on new & `continue` delta turns, local classifier + local utility responses (`session-summary`, `steering-ack`), bounded Chrome TabPool (1..4 tabs, default 3), `GET /health`, `GET/DELETE /sessions`, atomic `.gagent/chat-store.json`, CDP auto-recovery, CDP Focus Emulation (`Emulation.setFocusEmulationEnabled`) for background/locked-screen runs, 4xx non-retryable auth/focus error codes, opt-in `LV24_GATEWAY_QUOTA_FALLBACK=1` |
| Model selection | ✅ verified | default `lv24-neon`; `/model` shows only working `lv24-auto`, `lv24-hydrogen`, `lv24-neon`; `flash-lite` maps to `hydrogen`; Carbon/unknown `lv24-*` return HTTP 400 |
| Autonomous permissions | ✅ verified | launcher defaults to `--approval-mode yolo`, `folderTrust.enabled=false`, all 5 MCP servers trusted, `policies/lv24-autonomous.toml` covers main & swarm subagents (`--approval-mode plan` stays read-only) |
| Ops CLI & named sessions | ✅ verified | `lv24-gemini doctor [--json]`, `gateway start|status|stop|restart|logs`, `sessions list|delete|clear`, `autopilot [start|status|logs|stop]`, `help`, `LV24_GEMINI_PROFILE=default`, `--session <id>`, `--device <name>` |
| Profile & Swarm | ✅ 19/19 checks | `scripts/swarm-smoke.mjs`: 5 scoped MCP servers (`brain`, `engram`, `context7`, `codegraph`, `lv24-rdc`), 4 agents, `/swarm`, `/review`, `/verify`, `policies/lv24-autonomous.toml` |
| Launcher smoke | ✅ 6/6 + 5/5 | `scripts/launcher-smoke.mjs` (default + `--race`), clean stdout |
| Full test suite | ✅ 361/361 | `node --test test/*.test.mjs` (all 12 test files, 0 failures) |

### Key operational notes

- `lv24-rdc` MCP fallback uses first-party OAuth client `lv24-mcp-desktop` with baseline scopes (`devices:read files:read files:write`) so `/mcp auth lv24-rdc` offers optional `system:exec`/`processes:exec` on `id.lv24.by` (requires the loopback `/oauth/callback` seed update in `lv24-identity`).
- `basic-memory` stays excluded (`bm.exe mcp` broken with `annotated_doc`); `filesystem` stays excluded (built-in CLI tools cover it).
- Glic reasoning levels remain unavailable in the dedicated profile (managed Chrome policy/sync); normal Gemini web app supports `Auto`, `Hydrogen`, `Neon`.
