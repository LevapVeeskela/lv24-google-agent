# Architecture: lv24-google-agent (test bench)

## Goal

A small CLI that can:

1. ask Google AI Mode (`udm=50`) without a browser and print the answer;
2. run a local tool loop so AI Mode can act as a computer assistant;
3. stay transparent about the fact that the transport is an unofficial web
   protocol, not a supported API.

Non-goals for the test bench: production SLA, multi-user auth, headless
evasion, CAPTCHA solving, storing user data in the repo.

## Approaches considered

### A. Browserless HTTP client (chosen for `ask`)

- Real Chrome is used only once (`auth`) to obtain cookies.
- `GET /search?q=...&udm=50` -> tokens; `GET /async/folwr` -> answer HTML.
- Pros: fast, no browser process per query, easy to test and script.
- Cons: relies on internals; cookies expire; blocked if Google challenges the
  session; no vision/upload support.

### B. Browser automation via CDP (fallback)

- Drive the real AI Mode UI: navigate, type, read `[data-subtree*="aimfl"]`.
- Pros: uses the real page, handles consent/chat state, supports image upload
  and Canvas; more robust against markup changes than raw HTTP.
- Cons: visible browser needed in the tested environment; headless was blocked;
  slower; UI selectors can change.

### C. Official API / local model (recommended for production computer use)

- Gemini API function calling, or a local model with a tool schema.
- Pros: supported, predictable, real function calling, no bot protection.
- Cons: cost or local hardware; different product from Google AI Mode.

**Recommendation:** A for the CLI, B as a recovery/vision fallback, C if the
goal is a reliable daily computer assistant. The test bench implements A and
the local tool loop; B is a documented next step.

## Components

```
src/cli.mjs          command parsing, output, error hints
src/auth-chrome.mjs  launch dedicated Chrome, export cookies via CDP
src/cdp.mjs          minimal CDP WebSocket client + target helper
src/http.mjs         CookieJar, redirect-aware fetch, entity decode
src/google.mjs       page -> tokens -> folwr -> answer
src/html.mjs         token parsing and aimfl answer extraction
src/tools.mjs        shell/read/write/list/open_url with --yes gate
src/agent.mjs        JSON tool-call loop, step limit, transcript compaction
```

Data:

```
.gagent/cookies.json     Google session cookies (gitignored)
.gagent/chrome-profile/  dedicated Chrome profile (gitignored)
```

## Commands

- `auth`: visible Chrome with `--user-data-dir=.gagent/chrome-profile`,
  navigate to `?q=&udm=50`, wait, export cookies, close.
- `ask "..."`: browserless flow; prints text or `--json`.
- `agent "..."`: loop:
  1. send system prompt + task + compacted history;
  2. model replies with one JSON object;
  3. `{"tool":...}` -> execute locally -> append `TOOL_RESULT`;
  4. `{"final":"..."}` -> stop;
  5. max 6 steps; invalid JSON gets one repair attempt.

## Tool-call protocol

```
{"tool":"shell","args":{"command":"Get-Date"}}
{"tool":"read_file","args":{"path":"C:\\..."}}
{"tool":"write_file","args":{"path":"C:\\...","content":"..."}}
{"tool":"list_dir","args":{"path":"C:\\..."}}
{"tool":"open_url","args":{"url":"https://..."}}
{"final":"..."}
```

The model followed the protocol verbatim in the feasibility test. The CLI
still validates every call and refuses unknown tools.

## Safety

- `--yes` is required for `shell` and `write_file`; without it the tool returns
  a confirmation error.
- Step limit and 30 s shell timeout.
- 8 KB tool-output truncation.
- No CAPTCHA bypass, no credential logging, no secrets in prompts.
- The agent prompt says not to perform destructive actions without necessity,
  but the real guard is the `--yes` gate and the operator.

## Known gaps / roadmap

1. `chat` REPL with `folif` follow-ups (conversation state) and `/new`.
2. Browser-CDP fallback: `ask --browser`, image upload, screenshot vision.
3. Robust answer formatting (Markdown, lists, links, citations).
4. Cookie refresh detection and a `doctor` command.
5. Agent hardening: command allowlist, workspace jail, audit log, redaction,
   JSON schema validation, per-tool permissions.
6. Recorded-fixture tests for the HTTP flow; fake-`askFn` tests for the agent.
7. If daily reliability matters: switch the reasoning layer to Gemini API or a
   local function-calling model; keep this CLI as the computer-tool executor.
