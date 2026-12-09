# Status — lv24-google-agent

Updated: 2026-12-10  
Baseline commit: `77205b2` (initial test bench); the current working tree
contains the swarm changes described below (not committed yet).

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
| Full suite | ✅ 178/178 | `npm test` |

## Known gaps

1. ✅ Long answers return the full `aimc` text; same-line source chips,
   trailing `/goto?url=` citations and concatenated UI labels are stripped.
   Remaining heuristics are phrase-based boundaries (RU/EN) and source-name
   over/under-cutting.
2. **Gemini in Chrome (Glic)** wrapper not built. Research is in
   `docs/gemini-glic.md`; a dedicated Chrome window is waiting for owner
   sign-in. Model selection and reasoning require a logged-in profile.
3. `docs/review.md` reviews baseline `77205b2`; the swarm fixes address the
   three blockers and most P1s, but there is no second full review yet.
4. The review worktree `tmp/review-baseline` and the debug browser on port 9444
   are temporary; clean up after commit.

## Next

- Commit the AI Mode swarm changes (`README`/docs updated, 178 tests).
- Optional second skeptical review of the current tree.
- After owner signs in to Gemini: map enabled `data-mode-id` values, reasoning
  switch, answer DOM, and implement `gagent gemini` + coding loop.
