# Status — lv24-google-agent

Updated: 2026-12-10  
Current commit: `608eb65` (hardened AI Mode CLI + stateful chat). The Gemini
backend is being added in a separate working-tree change.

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
| Full suite | ✅ 213/213 | `npm test` |
| Gemini Glic backend | ✅ 26 tests | `src/gemini.mjs`; anonymous model list live; signed-in model/reasoning/answer awaits owner login |
| Gemini CLI integration | ✅ 9 tests | `gemini auth/models/ask/code`; `gemini models --port 9555` live: Auto enabled, H/N/C locked |

## Known gaps

1. ✅ Long answers return the full `aimc` text; same-line source chips,
   trailing `/goto?url=` citations and concatenated UI labels are stripped.
   Remaining heuristics are phrase-based boundaries (RU/EN) and source-name
   over/under-cutting.
2. **Gemini in Chrome (Glic)** backend is implemented (`src/gemini.mjs`, 26
   tests); CLI integration in progress. Anonymous `listModels` works (Auto
   only). Signed-in model IDs, reasoning switch, answer DOM and a real
   `askGemini` need the owner sign-in; a dedicated Chrome window is open.
3. `docs/review.md` reviews baseline `77205b2`; the swarm fixes address the
   three blockers and most P1s, but there is no second full review yet.
4. The review worktree `tmp/review-baseline` and the debug browser on port 9444
   are temporary; clean up after commit.

## Next

- Commit the AI Mode swarm changes (`README`/docs updated, 178 tests).
- Optional second skeptical review of the current tree.
- After owner signs in to Gemini: map enabled `data-mode-id` values, reasoning
  switch, answer DOM, and implement `gagent gemini` + coding loop.
