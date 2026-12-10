# Chat continuity and model selection for lv24-gemini

- **Date:** 2026-12-10
- **Repo:** `C:\0project\lv24-google-agent\main`
- **Status:** design for implementation
- **Owner requirement:** new chats only for a new session (one `lv24-gemini` launch) or a new subagent; a tool loop and later TUI prompts continue in the same chat. The model and thinking level must be selectable.

## Root cause (evidence)

`gateway/server.mjs:645-656` calls `getSession()` and then **unconditionally** `resetChat(session)` before every `askGemini`. One CLI turn with tools is 2+ requests, so every request creates a new Gemini web chat. `askGemini` returns `url` (`src/gemini.mjs:3335`) but the gateway discards it.

Live evidence: a chat URL becomes `https://gemini.google.com/app/<32-hex>` after the first answer, is stable across turns, and navigating back restores history and context. The URL is not available before the first answer.

The gateway also hardcodes `MODEL` (`server.mjs:34`) and ignores the request model and `thinkingConfig`. The CLI puts the model in the URL path (`.../models/<name>:generateContent`); `--model` is free-form, while `/model` validates against static `modelDefinitions`/settings.

## Design

### Session identity

- The launcher generates `sessionId = crypto.randomUUID()` per process and adds
  `GEMINI_CLI_CUSTOM_HEADERS='X-LV24-Session: <id>'` (append to any existing value, comma-separated).
- The CLI parses this env and sends the header on every API request (`customHeaderUtils.ts`).
- The gateway reads `x-lv24-session`; fallback `default`.
- A new `lv24-gemini` process = new session id = new chats. A reused gateway is shared, so the header is the only conversation handle.

### Conversation key

- `main` when `systemInstruction` contains `You are Gemini CLI`.
- Otherwise a subagent: `sha1(first 200 chars of systemInstruction) + ':' + sha1(first user text)`.
- `key = sessionId + '|' + (main ? 'main' : subagentKey)`.
- A subagent task is the first user text, so two tasks of the same agent type get separate chats; a tool loop keeps the same key.

### Chat store and reuse

- `Map<key, { url, records }>` with an LRU cap (50).
- `records` is the gateway's linearized transcript (`transcriptRecords`).
- On a request:
  1. If the entry has a URL and `records` is a strict prefix extension of the stored records, this is a continuation: navigate to the stored chat URL, wait until the restored history renders, send only the appended records as a delta.
  2. Otherwise: `resetChat` (new chat), send the full prompt. After the answer, capture `result.url` (or `location.href`), normalize it to `/app/<hex>`, and store `{url, records}`.
  3. If navigation or the prefix check fails, fall back once to a new chat + full prompt.
- Delta prompt: `<continue>` + serialized appended records + the existing output contract + a note that the system prompt, tools and prior transcript are in this chat.
- Prefix check: `JSON.stringify(prev) === JSON.stringify(next.slice(0, prev.length))`. Do not send a delta when compression/coalescing changed the prefix; fall back to a new chat.
- History wait: store the real `user-query` count per chat entry. At creation, after the answer, read `document.querySelectorAll('user-query').length` (default 1 if unreadable); on a continuation, wait for `count >= stored.userQueries`, then after the answer store the new count. Never count synthetic user-text records: from turn 3 they make the chat look incomplete or complete too early.

### Model selection

- Parse the requested model from `req.url` (`models/<name>`); strip `lv24-` and call `normalizeModel`.
- Mapping: `lv24-auto` -> `auto`, `lv24-hydrogen` -> `hydrogen`, `lv24-neon` -> `neon`, `lv24-flash` -> `flash`. `carbon` -> 400 (locked). Unknown -> 400 with the choices.
- Precedence: explicit request model > `LV24_GATEWAY_MODEL` > `neon`.
- `thinkingLevel` (from `generationConfig.thinkingConfig`): `HIGH` -> `neon`, `LOW`/`MEDIUM` -> `hydrogen`, only when no explicit `lv24-*` model was requested. Explicit model wins.
- `GET /v1beta/models` lists `lv24-auto`, `lv24-hydrogen`, `lv24-neon`, `lv24-flash` (and keeps `displayName: 'LV24 Gemini Web'` + `servedModel` for the launcher identity probe).
- Profile `settings.json` adds `modelConfigs.modelDefinitions` for the same names so `/model` accepts them without forking the CLI.

### Known limitations

- The normal Gemini web app has no low/medium/high reasoning control; the mapping is a model proxy, not true reasoning levels. Glic reasoning remains unavailable.
- Carbon/Ultra stays locked.
- Model selection costs a menu click and verification per turn; UI drift can throw.
- The web chat grows server-side; deltas keep the gateway prompt small, but the web app may compress long histories.

## Tests

- Pure: session header parsing, main/subagent key, prefix check, delta builder, URL normalization, model mapping, thinking mapping, LRU.
- Endpoint: `/v1beta/models` lists lv24 models and keeps the probe fields.
- Live: one tool-loop prompt creates one chat (`chat=new` then `chat=continue`); two TUI prompts share one chat; two subagents get two chats; `--model lv24-hydrogen` selects the fast web model; `thinkingLevel` mapping is visible in the log.
