# Follow-up / chat protocol research (2026-12-10)

Scope: determine the best multi-turn design for a future `chat` command.
Method: live Google AI Mode (`udm=50`) requests with the existing
`.gagent/cookies.json`, sequential only, 3 s+ apart. Three answer-generating
prompts in total; no CAPTCHA, `429` or `/sorry` was hit.

This file records only status codes, byte counts and attribute names/lengths.
Token and cookie values are never printed here.

## Verdict

| Question | Answer | Confidence |
|---|---|---|
| Can `chat` use `folif` follow-ups? | **Yes**, proven end to end | High |
| Is the conversation continued server-side? | **Yes** — "4" then "×3" returned "12" | High |
| Are conversation tokens in the `folwr` HTML? | **No** — they are in the page shell only | High |
| Is the first turn possible without `folwr`? | **Yes** — `folif` answers turn 1 directly | High |
| Does the response return chat history? | **No** — only the new answer | High |
| Recommended `chat` design | `folif` session + stateless fallback | Medium-high |

## Proven sequence

### 0. Bootstrap: page shell (once per session)

```
GET https://www.google.com/search?q=<first prompt>&udm=50&hl=ru
```

HTTP `200`, 516,320 bytes in this run. The shell carries every token needed
for a chat session. Observed attribute lengths (values omitted):

| Attribute | Length | Used as |
|---|---|---|
| `data-srtst` | 48 | `srtst` |
| `data-ei` | 23 | `ei` |
| `data-elrc` | 195 | `elrc` (conversation element ref, stable across turns) |
| `data-xsrf-folif-token` | 48 | `_xsrf` for `folif` |
| `data-xsrf-folwr-token` | 48 | `_xsrf` for `folwr` (unchanged flow) |
| `data-garc` / `data-lro-token` / `data-lro-signature` | 90 / 146 / 11 | `folwr` only |

The 48-char values are `token:epoch-ms` strings. Send the **whole attribute
value** including the suffix, exactly as the current `folwr` code does.

`data-async-elrc` (231) and `data-async-folif-xsrf-token` also exist on a
hidden lazy-load element; they were not needed for chat (untested).

Important: the `folwr`/`folif` **response fragments do not contain** `elrc`,
`xsrf`, `srtst` or `ei`. They contain `data-mstk` blocks (see below). Any
implementation that tries to start a chat from a `folwr` fragment alone will
fail; keep the shell tokens from step 0.

### 1. First turn: `folif`, no `mstk`

The page's own URL builder (`wg()` in the shell bundle) packs `_fmt` and
`_xsrf` into a single `async` parameter. They must not be sent as separate
query parameters.

```
GET https://www.google.com/async/folif
  ?srtst=<data-srtst>
  &ei=<data-ei>
  &q=<prompt>
  &elrc=<data-elrc>
  &yv=3
  &hl=ru
  &udm=50
  &async=_fmt:adl,_xsrf:<data-xsrf-folif-token>
```

Headers as for `folwr`: `Referer: https://www.google.com/`,
`x-sg-e: 2,isrpe=1,hcs=1`, Chrome UA, `Accept-Language: ru-RU,...`, cookies.

Observed: HTTP `200`, 129,700 bytes, 1,132 ms, one
`[data-subtree="aimfl"]` block with the answer. `folif` has **no** `category`
parameter (only `folsrch` uses `category=search-101`; `folwr` uses
`search-201` separately).

### 2. Next turns: `folif`, `mstk` + `csuir=0`

Each successful response contains exactly six hidden sibling elements with
`data-mstk` (167 chars each, same `data-msei`). The shell's own code selects
the **last** `[data-mstk]` in document order for the URL token. That value is
the conversation handle for the next request:

```
GET https://www.google.com/async/folif
  ?srtst=<data-srtst>
  &ei=<data-ei>
  &q=<prompt>
  &elrc=<data-elrc>            (same value as turn 1)
  &mstk=<last data-mstk from the previous response>
  &csuir=0
  &cs=0
  &yv=3
  &hl=ru
  &udm=50
  &async=_fmt:adl,_xsrf:<data-xsrf-folif-token>
```

Observed: HTTP `200`, 129,642 bytes, 1,487 ms. Prompt
`"Умножь предыдущий ответ на три"` returned `"Двенадцать."`, i.e. the server
used the previous answer ("Четыре"). Continuation is real, not prompt replay.

Semantics confirmed from the responses:

- `elrc` stays constant for the session; it is not returned in fragments.
- `mstk` **rotates every turn**: six new values per response, no reuse of the
  previous turn's tail hash. Take the last one after each turn.
- Turn 1 returned `data-session-thread-id` (23 chars, equal to
  `data-container-id`); later turns did not repeat it. It was not needed for
  continuation and can be stored as metadata only.
- A fragment contains only the **new** answer (turn 2 had zero occurrences of
  the previous answer). The client must keep its own transcript for display.

## What failed and why

| Attempt | Status | Bytes | Cause |
|---|---|---|---|
| `folif` with `_fmt=adl` and `_xsrf=...` as separate query params (3 variants: plain, +`cs`/`csuir`/`stkp`, +async-elrc) | `400` ×3 | 1,555 each | Client bug: the page sends one `async=_fmt:adl,_xsrf:<token>` parameter. Google's error page gives no detail |
| Starting from `folwr` tokens only | n/a | n/a | `elrc`/`folif` xsrf are absent from the `folwr` fragment; they only exist in the page shell |
| `cs=0` in isolation | not isolated | n/a | Included in the successful turn-2 request, but turn 1 succeeds without `cs`, so treat `cs=0` as "safe, not proven required" |
| `cs=1`, or `folif` without any `_xsrf` | not tested | n/a | Budget limit reached. `folwr` returns `400` without `_xsrf`, so a missing xsrf is expected to fail here too |
| `data-async-elrc` + `data-async-folif-xsrf-token` in a well-formed request | not tested | n/a | Only exercised in the malformed round; `data-elrc` is the proven path |

The `400` page was the generic "malformed or illegal request" page (1,555
bytes); it does not name the bad parameter.

## Rate-limit observations

- 8 HTTP requests total in under 5 minutes: 2 for `ask` (page + `folwr`),
  1 shell probe, 3 malformed `folif` (`400`), 1 turn-1 `folif`, 1 turn-2
  `folif`.
- All sequential; ≥3 s between `folif` attempts; no parallel requests.
- No `429`, no `/sorry/index`, no CAPTCHA, no cookie challenge.
- Latency: `ask` 3,075 ms (page + `folwr`); `folif` 1,132 ms (turn 1) and
  1,487 ms (turn 2).
- No cookie file was rewritten during the tests (each script loaded a fresh
  jar). A real session should keep one in-memory `CookieJar` for all turns so
  `Set-Cookie` updates from every hop are retained.

## Recommendation for the `chat` command

Use **`folif` stateful chat** as the primary path, with a **stateless `ask`
fallback** when the session state is lost.

Session object:

```
{
  jar,                 // one CookieJar for the whole chat, reused
  elrc,                // from the shell; constant
  folifXsrf,           // from the shell; constant in tests
  srtst, ei,           // from the shell; constant in tests
  mstk,                // null before turn 1; last data-mstk after each turn
  threadId,            // optional, turn 1 only
  transcript: []       // client-side; server does not return history
}
```

Flow:

1. `/new` or start: load the shell with the first prompt (proven) or the AI
   Mode home page (untested; verify before relying on it), extract tokens.
2. Turn 1: `folif` with `srtst`, `ei`, `q`, `elrc`, `yv`, `hl`, `udm`,
   `async=_fmt:adl,_xsrf:<folif xsrf>`.
3. Turns 2..N: add `mstk` (last from the previous response), `csuir=0`,
   `cs=0`.
4. After every turn: refresh `mstk` from the last `[data-mstk]`; keep `elrc`;
   append the answer to the local transcript.
5. `/new`: drop `mstk`/`elrc`, load a new shell.
6. Errors: on `400` reload the shell once and retry (note: this starts a new
   conversation); if it fails again, switch to stateless `ask()` with
   compacted history. On `429`/`/sorry` stop immediately and tell the user to
   re-run `auth`; never auto-solve a challenge.

Why stateful `folif` over stateless:

- Server keeps the context; the client does not resend Q/A history and stays
  clear of the 8 KB textarea limit.
- Faster: ~1.1-1.5 s per turn vs ~3.1 s for `ask` (page + `folwr`).
- Exact chat semantics (the model saw "Четыре" when asked to multiply).

Stateless `ask` remains the fallback and the only safe choice when the
conversation token is invalidated (cookie rotation, long pause, `400`).

Implementation note for `src/google.mjs` (not changed in this task): `ask()`
currently drops the page HTML and tokens. A chat layer needs either
`ask()` to return `{ tokens, pageHtml }` or a small `openSession()` that
performs step 0 and shares the parsed token set. Keep `folwr` for the
one-shot `ask` command; `chat` can skip it entirely.

## Risks

1. **Opaque lifecycle.** `elrc`/`mstk` are internal, session-bound tokens. A
   pause, cookie rotation or server-side expiry can produce `400`; recovery
   always costs the server-side context.
2. **`mstk` selection is an inference.** Using the last of six `[data-mstk]`
   elements mirrors the page's own helper, but it is undocumented and can
   change with markup.
3. **No history in responses.** A chat UI must render its own transcript; it
   cannot reconstruct earlier turns from a single fragment.
4. **Bot protection.** `folif` is the "typed prompt" path in the real UI
   (which also triggers BotGuard validation there). Our bare HTTP request
   worked three times, but this path may be scrutinized more than direct
   `q=` + `folwr`.
5. **Markup/protocol drift.** Token names, `async` packing and the six-block
   `data-mstk` layout are unofficial and can change without notice.
6. **URL length and logging.** A `folif` URL carries ~167 chars of `mstk` and
   ~195 chars of `elrc`; log redaction is mandatory (same rule as `reqpld`).
7. **Privacy.** The conversation persists on Google's side; do not send
   secrets or personal data.

## Evidence summary

| Step | Status | Bytes | Latency | Result |
|---|---|---|---|---|
| `ask` 2+2 (page + folwr) | 200 / 200 | folwr 119,631 | 3,075 ms | "Четыре." |
| Shell probe (`q=` page) | 200 | 516,320 | n/a | all tokens present |
| `folif` malformed ×3 | 400 ×3 | 1,555 each | 460 / 94 / 102 ms | generic error page |
| `folif` turn 1 | 200 | 129,700 | 1,132 ms | "Четыре." |
| `folif` turn 2 (+`mstk`) | 200 | 129,642 | 1,487 ms | "Двенадцать." (context used) |

Reproduction scripts (outside the repo, throwaway):
`tmp/followup-research/q1-baseline.mjs`, `q2-shell-probe.mjs`,
`q2-folif.mjs` (malformed round), `q2b-folif.mjs` (working turn 1),
`q3-followup.mjs` (turn 2). Captured HTML and token JSON stay in that
directory and must not be committed.
