# lv24-google-agent

Test bench for a CLI client of **Google AI Mode** (`udm=50`) plus a local
computer-tool loop.

Status: **research prototype** (2026-12-10). It works, but it is an unofficial
client of a Google web product. Read the risks before using it as a daily tool.

## What works

- Browserless `ask`: fetch the AI Mode page, extract the internal `folwr`
  tokens, fetch the answer fragment and print the answer. Verified with the
  `ask` command: 444 KB page -> 121-123 KB answer fragment, HTTP 200.
- `auth`: opens a dedicated Chrome profile, loads AI Mode and saves the Google
  cookies needed by the browserless flow.
- `agent`: local tool-call loop. Google AI Mode follows a strict JSON protocol
  (`{"tool":"shell","args":{"command":"Get-Date"}}` was returned verbatim).
  Tools: `shell`, `read_file`, `write_file`, `list_dir`, `open_url`.
  Side-effect tools require `--yes`.
- `chat`: stateful multi-turn chat via `folif`; the second turn remembers the
  server-side context. Falls back to stateless `ask` if the session expires.
- `ask --browser`: CDP fallback that drives a real Chrome tab; useful when the
  HTTP flow is challenged. Extracts the full answer from `aimc`, not only the
  `aimfl` highlight.
- `doctor`: local checks for Node, cookies, Chrome, `pwsh` and the data dir.
- `agent --json`, `ask --json` and `chat --json` for machine-readable output.

## What does not work / limits

- **No login is required** in the tested environment, but AI Mode still needs
  cookies produced by a real Chrome load. A bare Node `SOCS`+`NID` bootstrap
  returns a 96 KB non-AI page. The exact set varies: the `auth` profile
  produced 3 cookies (`SEARCH_SAMESITE`, `AEC`, `__Secure-ENID`) and worked;
  another profile produced 6 (`SEARCH_SAMESITE`, `AEC`, `SOCS`, `DV`,
  `__Secure-STRP`, `NID`, without `__Secure-ENID`).
- **Headless Chrome is blocked** in the tested environment: a fresh headless
  profile got Google's "unusual traffic" page. Use the visible `auth` browser.
- **No native function calling.** AI Mode has no API for local tools; the
  agent loop asks the model to emit JSON and executes it locally. It followed
  the protocol in tests, but it can drift or refuse.
- **AI Mode is not a computer-control agent.** Its UI tools are add
  images/files, create images, Canvas and a model picker. Local OS control is
  implemented by this CLI, not by Google.
- **ToS / bot protection.** Automated access to Google Search/AI Mode can hit
  CAPTCHA, rate limits or account restrictions. This is not a supported API.
- **Fragile internals.** Token names and HTML markers (`data-subtree="aimc"`,
  `aimfl`, `folwr`, `folif`, `_xsrf`, `garc`, `mstk`, `elrc`) are web internals
  and can change without notice.
- **Privacy.** Prompts and tool results are sent to Google. Do not send
  secrets, tokens, personal data or confidential code.

## Requirements

- Node.js 22+ (tested on Node 24).
- Google Chrome installed (`auth` and `ask --browser`).
- PowerShell 7 (`pwsh`) on Windows for the shell tool.
- Windows is the primary target; other platforms need a shell/tool adjustment.

## Quick start

```powershell
cd C:\0project\lv24-google-agent\main
npm install

# 1. One-time auth: opens a dedicated Chrome window, loads AI Mode,
#    saves cookies to .gagent/cookies.json and closes the window.
npm run auth

# 2. Ask
npm run ask -- "Кто изобрёл телефон? Ответь в двух предложениях."

# 3. JSON output
npm run ask -- --json "Скажи одно слово: привет"

# 4. Stateful chat (folif); /new clears, /exit quits
npm run chat

# 5. Browser/CDP fallback
npm run ask -- --browser "Объясни в трёх предложениях, что такое фотосинтез."

# 6. Local tool loop (side-effect tools require --yes)
npm run agent -- --yes "Узнай текущую дату через PowerShell и ответь одним предложением."

# 7. Read-only agent (shell/write are refused, read-only tools still work)
npm run agent -- "Прочитай package.json и скажи имя пакета."

# 8. Local diagnostics, no Google request
npm run doctor -- --json
```

The `auth` window is visible on purpose. If Google shows a consent screen or a
CAPTCHA, resolve it in that window before the configured wait expires
(`--wait 20000`). `auth` keeps only anonymous Google cookies and drops account
cookies (`SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, ...); do not sign in to the
AI Mode profile. Warnings are printed and included in `--json`.

## How it works (short)

```
GET /search?q=<prompt>&udm=50&hl=ru          -> page shell + tokens
GET /async/folwr?...&async=_fmt:adl,_xsrf:X  -> answer HTML fragment
extract full answer from [data-subtree="aimc"] (aimfl is only the highlight)
```

For `chat`, the first turn uses `/async/folif` with `elrc`; follow-ups add the
rotating `mstk` and `cs=0&csuir=0`. The server keeps the context, so the client
does not resend the transcript.

The page must be loaded with a real Google cookie set. Observed sets range
from 3 cookies (`SEARCH_SAMESITE`, `AEC`, `__Secure-ENID`) to 6
(`SEARCH_SAMESITE`, `AEC`, `SOCS`, `DV`, `__Secure-STRP`, `NID`, without
`__Secure-ENID`) depending on the profile and consent
state. Values are stored only in `.gagent/cookies.json`, which is gitignored.

See [docs/feasibility.md](docs/feasibility.md),
[docs/protocol.md](docs/protocol.md) and
[docs/architecture.md](docs/architecture.md).

## Gemini in Chrome (Glic)

The "Спросить Gemini" side panel is a separate backend: `chrome://glic` is a
Mojo host page whose webview loads `https://gemini.google.com/app`. Its model
picker (3.5 Flash-Lite, 4 Hydrogen, 4 Neon, 4 Carbon) and reasoning switch live
in the Gemini web app. Anonymous sessions only enable Auto; Neon requires AI
Pro and Carbon requires Ultra. See [docs/gemini-glic.md](docs/gemini-glic.md).
The CDP backend is in `src/gemini.mjs` (models, reasoning, ask, answer
extraction). The CLI exposes:

```powershell
node src/cli.mjs gemini auth            # open a dedicated profile; sign in once
node src/cli.mjs gemini models --json   # Auto/Hydrogen/Neon/Carbon availability
node src/cli.mjs gemini ask "..." --model neon --reasoning
node src/cli.mjs gemini code "..." --yes --model neon --reasoning
```

It drives the logged-in Gemini web app and reuses the local tool loop; it never
exports account cookies. Anonymous sessions only enable Auto; after sign-in the
normal web app exposes Auto/Hydrogen/Neon (Carbon stays locked without Ultra).
`gemini code --model neon` is verified live: the model called `read_file` and
answered. `gemini models --glic` shows the full Glic menu/reasoning levels for
diagnostics; the Glic chat channel/reasoning is not usable in the dedicated
profile yet (managed Chrome profile/sync).

## LV24 Gemini CLI (vendored)

The official open-source Gemini CLI is pinned as a git submodule at `gemini-cli/` (Apache-2.0,
upstream `35ffa2f5c`, `0.75.0-nightly`). A local Gemini-API gateway
(`gateway/server.mjs`) feeds it from our signed-in Gemini web backend and
emulates tool calls, so the official TUI/tools/MCP work again for consumer
accounts.

```powershell
# interactive autonomous TUI (default --approval-mode yolo, model lv24-neon)
lv24-gemini

# resume a named chat session or target a specific lv24-RDC fallback machine
lv24-gemini --session sprint-1 --device Home

# diagnostics and background gateway control
lv24-gemini doctor
lv24-gemini gateway start | status | restart | stop | logs
lv24-gemini sessions list | delete <id> | clear
lv24-gemini autopilot start --tasks tasks.md --interval 15m   # + status | logs | stop
LV24_GEMINI_PROFILE=default lv24-gemini                     # portable profile (no local MCP paths)
LV24_GATEWAY_QUOTA_FALLBACK=1 lv24-gemini gateway start     # opt-in neon -> hydrogen -> auto downgrade
lv24-gemini help

# read-only headless check
node bin\lv24-gemini.mjs -p "List the files in src" --output-format text --approval-mode plan
```

For remote/web use, the existing Desktop Commander MCP bridge can launch it via
`start_agent_run(agent: "gemini")` after putting `bin\` on the device-agent
PATH (the `bin\gemini.cmd` shim). It is transport only; the model still comes
from our Gemini web gateway. Full details:
[docs/lv24-gemini-cli.md](docs/lv24-gemini-cli.md). The agentic LV24 profile
(MCP servers, inline workspace-policy digest, subagents, `/swarm`) lives in
`profiles/lv24/.gemini/` and is synced by the launcher; see
[the LV24 profile section](docs/lv24-gemini-cli.md#lv24-profile-agentic). Keep
the Apache-2.0 license and `docs/GEMINI_CLI_UPSTREAM.md` attribution; this is an
unofficial derivative, not affiliated with Google.

## Project layout

```
lv24-google-agent/
  main/            repository (this CLI and docs)
  ideas/           research notes and screenshots (outside the repo)
  tmp/             throwaway captures, profiles, logs (outside the repo)
```

## Tests

```powershell
npm test
```

The suite covers HTML answer extraction, token parsing, URL building, JSON
tool-call parsing and the side-effect confirmation gate. It does not contact
Google.

## Disclaimer

This project is not affiliated with Google. Use it for personal research only
and respect Google's Terms of Service. The authors are not responsible for
account restrictions or data exposure caused by automated use.
