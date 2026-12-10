# Gemini in Chrome (Glic) — research notes

Date: 2026-12-10
Chrome: 158.0.8127.108
Scope: analyze the "Спросить Gemini" side panel and plan a CLI wrapper with
model selection, reasoning mode and a coding loop.

## What the side panel is

- Internal name: **Glic**. Host page: `chrome://glic/` (title "Gemini in Chrome").
- The host page is a WebUI app; it talks to the browser through Mojo:
  - `glic.mojom.PageHandlerFactory`
  - `glic.mojom.PageHandler` / `PageHandlerRemote`
- The chat UI is a **webview** (`webview#guestFrame`, `partition=persist:glicpart`)
  that loads the Gemini web app. The default guest URL comes from the
  `glicGuestURL` load-time value; Chrome's binary contains
  `https://gemini.google.com/app/` (`contextual-tasks-gemini-base-url`).
- Therefore the model picker and reasoning switch are part of the **Gemini
  web app**, not a Chrome-specific UI. The side panel adds tab context and
  Chrome integration, but the chat backend is `gemini.google.com`.

## Model picker in the DOM

The model button:

```html
<button data-test-id="bard-mode-menu-button"
        aria-label="Выбор режима, сейчас используется Авто">Авто</button>
```

The menu items:

```html
<gem-menu-item role="menuitemradio" aria-checked="true|false"
               aria-disabled="true|false" data-mode-id="...">
  ...
</gem-menu-item>
```

Observed items (Russian UI):

| Label | Model | Availability |
|---|---|---|
| Авто | Auto | always |
| Быстрые ответы | 3.5 Flash-Lite | free / account-dependent |
| Повседневные дела | 4 Hydrogen | free |
| Глубокий анализ | 4 Neon | AI Pro / Ultra |
| Код и сложные задачи | 4 Carbon | Ultra (locked on AI Pro) |

The "Войти Для расширенного доступа" item appears anonymously; when signed
out, Hydrogen/Neon/Carbon have `aria-disabled="true"` and a lock icon. Auto is
the only enabled mode. The model IDs (`data-mode-id`) are empty for disabled
items and populated for enabled items; Auto had
`data-mode-id="cf41b0e0dd7d53e5"` in the anonymous test.

The reasoning switch ("Расширенные способности к размышлениям") appears in the
same menu for entitled models; it is a switch (`role="switch"` /
`mat-slide-toggle`) that is enabled/disabled per model.

## Chat transport

The Gemini web app sends a session-stream request, not a simple JSON API:

```
POST https://geminiweb-pa.clients6.google.com/v1/processSession
  ?VER=8&gsessionid=...&SID=...&RID=...&AID=...
  body: count=1&ofs=...&req0___data__=<base64 protobuf>
```

The anonymous Auto request contained the model ID
`cf41b0e0dd7d53e5` and the prompt. A `GET .../processSession?...RID=rpc...`
stream carries the response. This is a protobuf-over-form protocol; a
UI-driven CLI is safer than reimplementing it, but it can be captured for a
future HTTP backend.

The web app also uses `jscbatchexecute` (`/_/BardChatUi/data/batchexecute`)
for session/config RPCs (`otAQ7b`, `aPya6c`, `K4WWud`, `FQjvN`, `GPRiHf`,
`o30O0e` in one load).

## What a CLI wrapper needs

1. **Dedicated Chrome profile** (`.gagent/gemini-profile`) and one manual
   Google sign-in. Never export the account cookie jar to a file.
2. **UI driver via CDP**:
   - open `https://gemini.google.com/app?hl=ru` (or the side panel through
     `chrome://glic`/Alt+G);
   - select the model by clicking `[data-test-id="bard-mode-menu-button"]`
     and the matching `gem-menu-item` (by label/alias); check `aria-disabled`;
   - toggle the reasoning switch if requested;
   - type into `div[role="textbox"][aria-label*="Gemini"]`;
   - wait for the answer and extract the last response block;
   - upload code files via the "Загрузка и инструменты" menu / hidden file
     input if needed.
3. **Coding loop**: reuse the local `runAgent` tool protocol from the AI Mode
   backend; Gemini 4 Neon/Carbon returns JSON tool calls, the CLI executes
   read/write/shell/patch locally. Model + reasoning are set once per session.
4. **No anonymous promise**: Auto is available without login; Neon/Carbon
   require an entitled account. Detect availability at runtime and report it.
5. **Risks**: account session is highly sensitive; Google ToS; UI changes;
   model availability/quotas; long answers stream; the side panel's Chrome
   integration (tab context, auto-browse) is separate from the chat model.

## Status

- Host page, Mojo interfaces, guest URL and model menu are mapped.
- `src/gemini.mjs` implements the CDP backend (models, reasoning, ask, answer
  extraction, sanitized errors); `src/cli.mjs` exposes
  `gemini auth|models|ask|code`.
- Live anonymous `gemini models --port 9555`: Auto enabled
  (`modeId=cf41b0e0dd7d53e5`), Hydrogen/Neon/Carbon locked. `neon`/reasoning
  correctly raise typed unavailable errors.
- Signed-in validation is pending owner login: enabled `data-mode-id` values,
  reasoning toggle, real answer DOM and one `askGemini` prompt.
- `gemini auth` opens a dedicated profile and leaves the window for sign-in;
  account cookies are never exported by the CLI.
