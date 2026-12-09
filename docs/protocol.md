# AI Mode protocol notes (observed 2026-12-10)

These are observations from Chrome DevTools against a visible, non-logged-in
Chrome 158 session. They are not a contract; Google can change them at any
time.

## Request sequence

### A. Direct `q=` navigation (the CLI path)

```
GET https://www.google.com/search?q=<prompt>&udm=50&hl=ru
```

The page is server-rendered with a shell and hidden token attributes. It does
not yet contain the answer. Relevant attributes:

| Attribute | Used as |
|---|---|
| `data-srtst` | `srtst` query parameter |
| `data-garc` | `garc` query parameter |
| `data-ei` | `ei` query parameter |
| `data-lro-token` | `mlro` query parameter |
| `data-lro-signature` | `mlros` query parameter |
| `data-xsrf-folwr-token` | `_xsrf` inside the `async` parameter |

Then:

```
GET https://www.google.com/async/folwr
  ?srtst=<srtst>
  &garc=<garc>
  &mlro=<mlro>
  &mlros=<mlros>
  &ei=<ei>
  &q=<prompt>
  &yv=3
  &hl=ru
  &udm=50
  &stkp=0
  &cs=0
  &category=search-201
  &async=_fmt:adl,_xsrf:<xsrf-folwr>
```

Required headers in the tested environment:

```
Referer: https://www.google.com/
x-sg-e: 2,isrpe=1,hcs=1
User-Agent: <Chrome UA>
Accept-Language: ru-RU,ru;q=0.9,en;q=0.8
Cookie: <real Google cookie jar>
```

Response: `200 text/html`, about 120-125 KB. The **full answer** is in
`[data-subtree="aimc"]`; `[data-subtree="aimfl"]` is only the highlighted
first phrase (for example `Фотосинтез — это`). The static fragment can be a
streamed shell: the answer text may sit outside the `aimc` subtree in the raw
HTML, so the parser uses a text fallback anchored on the `aimfl` text/heading.

If `_xsrf` is omitted or the `folif` token is used instead of the `folwr`
token, the endpoint returns `400 Bad Request`.

### B. Chat UI: typed prompt

Typing into the AI Mode textarea and pressing Enter:

1. Fires a BotGuard-like validation request:
   ```
   GET /httpservice/retry/ValidationAsyncService/Validate
     ?aep=48&amc=1&source=chrome.crn.obic&sourceid=chrome&udm=50
     &reqpld=<opaque token>
   ```
   Response: `)]}'\n[""]` (10 bytes).
2. Fires a batchexecute request with `rpcids=PCck7e` (a session handshake).
3. Fires `GET /async/folif?...&elrc=<conversation token>...` (about 121 KB).
4. Updates the URL with `mstk=<token>`, `csuir=1`, `mtid=<id>`.

The typed path is not used by the CLI because it needs the BotGuard token and
the chat UI. Direct `q=` + `folwr` is simpler and worked repeatedly.

### C. Follow-up in an existing chat

`GET /async/folif?...&elrc=<conversation token>&cs=0&csuir=0...`

The `elrc` token is stable for the conversation; the server returns the full
conversation HTML (about 122 KB), including the new answer. A stateless CLI can
instead issue a new `q=` query with compacted history in the prompt. The
current prototype uses the stateless approach because it avoids BotGuard and
conversation-token lifecycle.

## Cookies

Observed cookie names (values are session data and are never committed):

| Cookie | Observed in |
|---|---|
| `SEARCH_SAMESITE` | both profiles |
| `AEC` | both profiles |
| `__Secure-ENID` | auth profile |
| `SOCS` | manual profile |
| `DV` | manual profile |
| `__Secure-STRP` | manual profile |
| `NID` | manual profile |

The exact set depends on the profile/consent state. The dedicated `auth`
profile produced 3 cookies and worked; another profile produced 6 and also
worked. A fresh Node request with only `SOCS` + `NID` returned a 96 KB page
with no AI Mode tokens, so a real Chrome load is the reliable bootstrap.
`auth` launches Chrome, waits for the page, and exports cookies via CDP
`Network.getAllCookies`.

Cookie file: `.gagent/cookies.json` (gitignored). Treat it as a credential.

## HTML markers

| Marker | Meaning |
|---|---|
| `data-subtree="aimc"` | full answer container |
| `data-subtree="aimfl"` | highlighted first phrase (not the whole answer) |
| `data-key="aimhl"` | answer highlight/placeholder |
| `data-async-elrc` | async conversation token |
| `data-xsrf-folif-token` | XSRF for `folif` |
| `data-xsrf-folwr-token` | XSRF for `folwr` |
| `data-srtst` | anti-bot/session token |
| `data-garc` / `data-lro-*` | request identity tokens |

## Error signatures

| Symptom | Likely cause |
|---|---|
| `400` from `/async/folwr` | missing/wrong `_xsrf`, or `folif` token used |
| `400` from `/async/folif` | wrong `elrc`/conversation state |
| 96-97 KB search page, no tokens | consent/cookie set incomplete |
| `/sorry/index?...` | bot detection (headless/fresh profile or flagged IP) |
| Empty answer / no `aimc`+`aimfl` | Google changed markup or refused the query |

## Safety notes

- Never log full cookie headers or `reqpld` values.
- Do not attempt to solve or bypass CAPTCHA automatically.
- Do not send secrets or personal data in prompts or tool results.
- Respect rate limits; add delays and stop on repeated 429/400/sorry pages.
