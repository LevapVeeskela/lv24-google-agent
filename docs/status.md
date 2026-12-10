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
| Full suite | ✅ 248/248 | `npm test` |
| Gemini Glic backend | ✅ | `src/gemini.mjs`; normal web app ask works with Neon; Glic UI/model/reasoning parsed; Glic chat not usable in a normal tab |
| Gemini CLI integration | ✅ 20 tests | `gemini auth/models/ask/code`; normal models Auto/Hydrogen/Neon (Carbon locked) |
| Gemini normal coding | ✅ live | `gemini code --model neon` read `package.json` via `read_file` and answered name/version |
| Gemini default ask | ✅ live | port 9666 copied profile; hidden `about:blank` target activation fixed, answer "работает" |
| Gemini reasoning | ⛔ | Glic side-panel feature; dedicated 9555 profile's Glic host fails (managed profile/sync), reasoning level not usable |

## Known gaps

1. ✅ Long answers return the full `aimc` text; same-line source chips,
   trailing `/goto?url=` citations and concatenated UI labels are stripped.
   Remaining heuristics are phrase-based boundaries (RU/EN) and source-name
   over/under-cutting.
2. **Gemini in Chrome (Glic)** normal web app backend works (Auto/Hydrogen/
   Neon; Carbon locked on Pro) and `gemini code --model neon` passed a live
   read-file task. The Glic side panel's reasoning level is parsed/reachable
   with `X-Glic` headers, but its chat channel needs the side-panel webview;
   the dedicated 9555 profile's `chrome://glic` host fails (managed
   profile/sync), so reasoning is not usable yet. Options: use the main Chrome
   profile with CDP (requires restart), or accept normal Neon without reasoning.
   The default `.gagent/gemini-profile` now contains the signed-in copied
   profile; `gemini models/ask/code` work without `--port 9555`. The default
   submit path was fixed by creating/activating a fresh target before typing.
   Glic reasoning itself remains unavailable in this managed profile.
3. `docs/review.md` reviews baseline `77205b2`; the swarm fixes address the
   three blockers and most P1s, but there is no second full review yet.
4. Temporary artifacts are cleaned: the baseline review worktree and the 9444
   debug browser are gone; the 9555 research profile is a backup under `tmp/`.
   The committed default profile is `.gagent/gemini-profile` (gitignored).

## Next

- Commit the submit fix, `docs/gemini-submit-review.md` and
  `docs/swarm-report.md` (248 tests).
- Optional full second review of the fixed tree.
- Glic reasoning remains the only unimplemented live feature: use the main
  Chrome profile with CDP (requires restart) or fix the dedicated profile's
  Glic host/managed policy.
