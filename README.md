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
- `agent --json` and `ask --json` for machine-readable output.

## What does not work / limits

- **No login is required** in the tested environment, but AI Mode still needs
  cookies produced by a real Chrome load. A bare Node `SOCS`+`NID` bootstrap
  returns a 96 KB non-AI page. The exact set varies: the `auth` profile
  produced 3 cookies (`SEARCH_SAMESITE`, `AEC`, `__Secure-ENID`) and worked;
  another profile produced 6 (`+ SOCS`, `DV`, `__Secure-STRP`, `NID`).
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
- **Fragile internals.** Token names and HTML markers (`data-subtree="aimfl"`,
  `folwr`, `_xsrf`, `garc`) are web internals and can change without notice.
- **Privacy.** Prompts and tool results are sent to Google. Do not send
  secrets, tokens, personal data or confidential code.

## Requirements

- Node.js 22+ (tested on Node 24).
- Google Chrome installed (only for `auth`).
- Windows is the primary target; the shell tool uses `pwsh`.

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

# 4. Local tool loop (side-effect tools require --yes)
npm run agent -- --yes "Узнай текущую дату через PowerShell и ответь одним предложением."

# 5. Read-only agent (shell/write are refused, read-only tools still work)
npm run agent -- "Прочитай package.json и скажи имя пакета."
```

The `auth` window is visible on purpose. If Google shows a consent screen or a
CAPTCHA, resolve it in that window before the configured wait expires
(`--wait 20000`).

## How it works (short)

```
GET /search?q=<prompt>&udm=50&hl=ru          -> page shell + tokens
GET /async/folwr?...&async=_fmt:adl,_xsrf:X  -> answer HTML fragment
extract [data-subtree*="aimfl"]              -> answer text
```

The page must be loaded with a real Google cookie set. Observed sets range
from 3 cookies (`SEARCH_SAMESITE`, `AEC`, `__Secure-ENID`) to 6
(`+ SOCS`, `DV`, `__Secure-STRP`, `NID`) depending on the profile and consent
state. Values are stored only in `.gagent/cookies.json`, which is gitignored.

See [docs/feasibility.md](docs/feasibility.md),
[docs/protocol.md](docs/protocol.md) and
[docs/architecture.md](docs/architecture.md).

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
