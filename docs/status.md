# Status — lv24-google-agent

Updated: 2026-12-10  
Current commit: `608eb65` (hardened AI Mode CLI + stateful chat). The Gemini
backend, vendored CLI, gateway v2 and LV24 profile are in the working tree
pending the next commit.

## LV24 Gemini CLI (vendored) + agentic profile

| Area | Status | Evidence |
|---|---|---|
| Vendored CLI | ? built | `gemini-cli/` (Apache-2.0, upstream `35ffa2f5c`), `npm ci` + bundle |
| Gateway v2 | ? 29 tests | faithful system prompt/transcript/tool schemas, 1..N calls, local classifier, fresh chat, 100K budget (`LV24_GATEWAY_MAX_CHARS`) |
| Text round-trip | ? live | `lv24-gemini -p "Say exactly: profile-ok"` -> `profile-ok` |
| Tool loop | ? live | `list_directory` executed by the official CLI; real file list returned |
| Swarm | ? live | two `invoke_agent` calls started 3 ms apart, both success (171 s) |
| Skills | ? live | 15 superpowers skills linked; `activate_skill` returned the first `verification-before-completion` checklist item |
| MCP | ? live | `mcp_brain_brain_open` returned the project goal and next action |
| Profile | ? 18 checks | `profiles/lv24/.gemini` (4 MCP servers with allowlists, 4 agents, `/swarm`, `/review`), synced by the launcher |
| Full suite | ? 288/288 | `npm test` |

Profile sync is additive and idempotent: gateway auth wins, `mcpServers` is
profile-owned (removed servers are pruned), and the old 77 KB
`AGENTS.workspace.md` copy is deleted. `basic-memory` is dropped because the
installed `bm.exe` fails with `ModuleNotFoundError: annotated_doc`; reinstall it
before re-adding. `filesystem` is intentionally absent (built-in tools cover it).

## Test bench

| Area | Status | Evidence |
|---|---|---|
| HTTP `ask` (browserless) | ✅ works | `/search` + `/async/folwr`, ~1.4–2.4 s |
| Auth | ✅ works | dedicated Chrome profile; 3 cookies in the current profile |
| Stateful `chat` | ✅ works | `folif` session, second turn remembers context |
| `agent` tool loop | ✅ works | `shell`/`read_file`, `--yes` gate |
| Agent hardening | ✅ 28 tests | jail, denylist, audit, redaction, safe `open_url` |
| HTML parser | ✅ full answers | `aimc` + text fallback; source-chip/UI cleanup in progress |
| Browser fallback | ✅ full answers | CDP flow, `parseAnswer` extraction, redacted URLs |
| Auth hygiene | ✅ 8 tests | account cookies dropped, lookalike domains rejected, atomic write |
| HTTP tests | ✅ 38 tests | cookies, redirects, redaction, entity decoding |
| CLI tests | ✅ 33 tests | stateful chat, piped EOF, flags, doctor, JSON errors |
| Session tests | ✅ 17 tests | `folif` turn 1/2, `mstk`, expiry |
| Full suite | ✅ 288/288 | `npm test` (includes 29 gateway + 11 profile tests) |
| Gemini Glic backend | ✅ | `src/gemini.mjs`; normal web app ask works with Neon; Glic UI/model/reasoning parsed; Glic chat not usable in a normal tab |
| Gemini CLI integration | ✅ 20 tests | `gemini auth/models/ask/code`; normal models Auto/Hydrogen/Neon (Carbon locked) |
| Gemini normal coding | ✅ live | `gemini code --model neon` read `package.json` via `read_file` and answered name/version |
| Gemini default ask | ✅ live | port 9666 copied profile; hidden `about:blank` target activation fixed, answer "работает" |
| Gemini reasoning | ⛔ | Glic side-panel feature; dedicated 9555 profile's Glic host fails (managed profile/sync), reasoning level not usable |

## Known gaps

1. ✅ Long answers return the full `aimc` text; same-line source chips,
   trailing `/goto?url=` citations and concatenated UI labels are stripped.
   Remaining heuristics are phrase-based boundaries (RU/EN) and source-name
   over/under-cutting.
2. **Gemini in Chrome (Glic)** normal web app backend works (Auto/Hydrogen/
   Neon; Carbon locked on Pro) and `gemini code --model neon` passed a live
   read-file task. The Glic side panel's reasoning level is parsed/reachable
   with `X-Glic` headers, but its chat channel needs the side-panel webview;
   the dedicated 9555 profile's `chrome://glic` host fails (managed
   profile/sync), so reasoning is not usable yet. Options: use the main Chrome
   profile with CDP (requires restart), or accept normal Neon without reasoning.
   The default `.gagent/gemini-profile` now contains the signed-in copied
   profile; `gemini models/ask/code` work without `--port 9555`. The default
   submit path was fixed by creating/activating a fresh target before typing.
   Glic reasoning itself remains unavailable in this managed profile.
3. `docs/review.md` reviews baseline `77205b2`; the swarm fixes address the
   three blockers and most P1s, but there is no second full review yet.
4. Temporary artifacts are cleaned: the baseline review worktree and the 9444
   debug browser are gone; the 9555 research profile is a backup under `tmp/`.
   The committed default profile is `.gagent/gemini-profile` (gitignored).
5. **Single Gemini tab:** the gateway serializes model turns through one Chrome
   tab. Swarm workers start together and overlap tool work, but their model
   turns queue; a wave costs roughly the sum of its turns. Keep N at 2-4.
6. **Plan mode hides MCP tools:** plan mode exposes only read-only built-ins
   plus MCP resource tools. Use `auto_edit` or `yolo` for a narrow MCP call and
   keep the prompt scoped; `--allowed-tools` is deprecated in favor of the
   policy engine.
7. **Visible window required:** a background or minimized Gemini tab returns
   `document.visibilityState` errors; the CLI retries. Keep the dedicated
   Chrome window visible. `context7` points at the npx cache path; reinstall it
   if the cache is cleaned.

## Next

- Commit the Gemini backend, vendored CLI, gateway v2, LV24 profile and tests
  (288 tests).
- Wire `start_agent_run(agent: gemini)` in Desktop Commander to `lv24-gemini`
  via the `gemini.cmd` shim (owner web-client test pending).
- Optional: run a real multi-turn coding task through the swarm; tune the
  gateway budget, MCP allowlists and agent prompts from the logs.
- Glic reasoning remains the only unimplemented live feature: use the main
  Chrome profile with CDP (requires restart) or fix the dedicated profile's
  Glic host/managed policy.
