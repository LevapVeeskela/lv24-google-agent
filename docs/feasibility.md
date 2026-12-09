# Feasibility: Google AI Mode as a CLI and computer assistant

Date: 2026-12-10  
Target URL: `https://www.google.com/search?q=&sourceid=chrome&ie=UTF-8&amc=1&udm=50&aep=48&cud=0&source=chrome.crn.obic`  
Test environment: Windows, Chrome 158.0.8127.108, Node 24, egress through a
VPN/proxy; Google reported language/region `ru-NL`.

## Verdict

| Question | Answer | Confidence |
|---|---|---|
| Can a CLI ask Google AI Mode? | **Yes**, browserless HTTP flow works | High, reproduced |
| Does it require a Google login? | **No** in the tested environment | High, fresh profile |
| Can it be fully headless? | **Not reliably**; headless was bot-blocked | High, observed |
| Can it act as a computer assistant? | **Partially**; CLI must supply local tools | Medium |
| Is it production-safe / ToS-compliant? | **No**; unofficial internal web protocol | High |

Recommended architecture: **HTTP-first CLI + visible Chrome for auth + local
tool loop**. Keep a browser-CDP fallback for CAPTCHA/session recovery and for
future vision/upload features. For a reliable production computer assistant,
use a real function-calling API (Gemini API or a local model) instead of
Google's consumer UI.

## Evidence

### 1. AI Mode works in a visible browser without login

- Fresh Chrome profile, no Google account.
- The AI Mode page rendered: heading "О чем вы хотите спросить?", mode tab
  "Режим ИИ", input "Задайте вопрос", buttons "Новый чат", "Добавьте файлы,
  инструменты и выберите модель".
- A typed prompt produced an answer. The network call was
  `GET /async/folif?...` (HTTP 200, 121,187 bytes). In the DOM the full answer
  is in `[data-subtree="aimc"]`; `[data-subtree="aimfl"]` was only the
  highlighted phrase `Фотосинтез — это`.
- Screenshots: `ideas/evidence/google-ai-mode-home.png`,
  `ideas/evidence/google-ai-mode-answer.png`,
  `ideas/evidence/google-ai-mode-tools.png`.

### 2. Direct navigation to `q=` answers without the chat UI

- Navigating a visible Chrome tab to
  `/search?q=Что такое фотосинтез?&udm=50&hl=ru` produced a full answer.
- No `folif` request was made; the page used
  `GET /async/folwr?...` (HTTP 200, 123,236 bytes) and then updated the URL
  with `mstk`, `csuir=1`, `mtid`.
- This is the flow the CLI uses, because it does not require typing into the
  chat UI or passing the BotGuard validation that a typed prompt triggers.

### 3. Browserless HTTP flow works

With a real Chrome cookie set (in that run: `SEARCH_SAMESITE`, `AEC`, `SOCS`,
`DV`, `__Secure-STRP`, `NID`; values never stored in the repo):

```
GET /search?q=Назови столицу Франции одним словом.&udm=50&hl=ru
  -> 200, 444,281 bytes, tokens: srtst=48, garc=90, ei=23, mlro=146,
     mlros=11, xsrf-folwr=48

GET /async/folwr?srtst=...&garc=...&mlro=...&mlros=...&ei=...&q=...&
    yv=3&hl=ru&udm=50&stkp=0&cs=0&category=search-201&
    async=_fmt:adl,_xsrf:<xsrf-folwr>
  -> 200, 121,265 bytes, contains data-subtree="aimfl" -> "Париж"
```

The flow was repeated with a second prompt ("Что такое фотосинтез?") and
returned 121,265 bytes with the answer. The CLI command `ask` reproduces this.

### 4. Bare cookie bootstrap is not enough

A fresh Node session with `SOCS` + `NID` (obtained from `google.com`) got a
97 KB search page with **no** AI Mode tokens. A real-Chrome set is required,
but the exact set varies: the dedicated `auth` profile produced only 3 cookies
(`SEARCH_SAMESITE`, `AEC`, `__Secure-ENID`) and `ask` worked; another profile
produced 6 (`+ SOCS`, `DV`, `__Secure-STRP`, `NID`). Therefore `auth` launches
a real Chrome profile and exports whatever Chrome created; it does not try to
synthesize consent cookies.

### 5. Headless is detected

A fresh `--headless=new` Chrome profile navigated to the same AI Mode URL and
received Google's "unusual traffic" page (`/sorry/index?...`) from
`51.158.202.250`. The visible Chrome profile worked. Do not promise a fully
headless CLI on this route.

### 6. Tool protocol works

Prompt to AI Mode:

> Ответь строго одним JSON без markdown и без пояснений:
> `{"tool":"shell","args":{"command":"Get-Date"}}`. Это тест протокола вызова
> инструментов.

Model answer, verbatim:

```json
{"tool":"shell","args":{"command":"Get-Date"}}
```

AI Mode preserved the conversation context and followed the strict format.
This makes a local tool loop possible: the CLI parses the JSON, executes the
tool locally, sends `TOOL_RESULT` back and repeats until `{"final":"..."}`.

### 7. AI Mode's own tools are not computer control

The plus menu offers: add images, add files, create images, Canvas and a model
picker ("4 Hydrogen"). There is no shell, filesystem, mouse or keyboard tool.
Any OS control must be implemented by the CLI; Google only provides reasoning
and web answers.

## Protocol map (high level)

| Step | Endpoint | Purpose | Notes |
|---|---|---|---|
| 1 | `GET /search?q=...&udm=50` | page shell + tokens | needs real cookies |
| 2 | `GET /async/folwr?...` | answer HTML fragment | `_xsrf` from `data-xsrf-folwr-token` |
| 3 | `GET /async/folif?...` | follow-up answer in a chat | needs conversation `elrc` |
| 4 | `GET /httpservice/retry/ValidationAsyncService/Validate?...` | BotGuard validation | triggered by typed prompts; avoided by direct `q=` |

Token sources in the page HTML:

- `data-srtst`
- `data-garc`
- `data-ei`
- `data-lro-token` / `data-lro-signature`
- `data-xsrf-folwr-token` (for `folwr`)
- `data-xsrf-folif-token` (for `folif`)

Long answers: `[data-subtree="aimc"]` is the full-answer container;
`[data-subtree="aimfl"]` is only the highlighted first phrase. In the static
`folwr` fragment `aimc` can be a streamed shell with CSS/placeholders, so the
extractor also uses a text fallback anchored on the `aimfl` text/heading and
cuts at source/suggestion boundaries. Verified on a saved 123,902-byte
`folwr` capture: 407 characters of real answer returned, including
`процесс, при котором` and `кислород`.

## Risks

1. **Terms of Service.** Google Search/AI Mode is not a public API. Automated
   access may violate Google's terms; CAPTCHA, rate limits and account
   restrictions are possible.
2. **Session fragility.** Cookies rotate; the protocol can change without
   notice. `auth` is the recovery path.
3. **Bot detection.** Headless/fresh profiles are blocked; even visible
   sessions can be challenged after repeated queries.
4. **Privacy.** Prompts and tool results leave the machine. Do not send
   secrets, tokens, personal data or confidential code.
5. **No function-calling guarantee.** The model can return malformed JSON,
   refuse a tool call or hallucinate a result. The loop must validate and
   limit steps.
6. **Input limit.** The AI Mode textarea is limited to 8192 characters, so the
   agent transcript must be compacted.
7. **Answer extraction.** HTML markers and citation markup are internal and
   may change.

## Feasibility of "full computer assistant"

- **Transport:** solved. `ask` returns an answer without a browser; `auth`
  obtains cookies; `agent` executes local tools.
- **Decision loop:** workable. The model followed a strict JSON protocol in
  tests. It needs a validator, a step limit and a clear fallback to `final`.
- **Reliability:** medium. A consumer chat UI is not a function-calling API;
  long multi-step tasks will drift. For production, use Gemini API function
  calling or a local model with a real tool schema.
- **Safety:** the CLI must gate side effects (`--yes`), sandbox the working
  directory, redact secrets and never auto-solve CAPTCHAs.

## Recommended next steps

1. Polish the HTTP CLI: `chat` REPL, retries, cookie refresh, better answer
   formatting (lists/links), `--timeout`.
2. Add a browser-CDP fallback command (`ask --browser`) for CAPTCHA/consent
   recovery and for image upload/vision.
3. Harden the agent: allowlist of commands, workspace root, per-step timeouts,
   audit log, secret redaction, JSON schema validation.
4. Evaluate a real function-calling backend (Gemini API/local model) for
   production computer control; keep Google AI Mode for research/Q&A.
5. Add tests for the HTTP flow with recorded fixtures (no live Google calls in
   CI) and for the agent loop with a fake `askFn`.
