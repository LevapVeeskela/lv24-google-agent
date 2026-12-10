# lv24-google-agent — project rules

Purpose: research CLI for Google AI Mode (`udm=50`) and a local computer-tool
loop. This is an unofficial client, not a Google API integration.

## Layout

- `main/` — repository with the CLI, tests and docs.
- `ideas/` — research material and screenshots (outside the repo).
- `tmp/` — throwaway captures, profiles and logs (outside the repo).

## Rules

- Never commit `.gagent/`, cookies, `reqpld` values, account data or unredacted
  HAR captures. Cookie values are credentials.
- Do not add CAPTCHA solving, headless evasion or account rotation. Stop and
  report when Google returns a bot check.
- `shell` and `write_file` require `--yes`; keep that gate. Do not remove it to
  make a demo simpler.
- Tests must not contact Google; use fixtures and a fake `askFn`.
- Keep the HTTP flow and the browser flow separate. `ask` is HTTP; a future
  `--browser` fallback must not leak into the default path.
- When changing tokens/HTML extraction, update `docs/protocol.md` and
  `docs/feasibility.md`.
- Do not store prompts or answers with personal data in the repo.

## Verification

```powershell
npm test
node src/cli.mjs doctor
node src/cli.mjs ask --json "Скажи одно слово: привет"
node src/cli.mjs ask --browser --json "Объясни в двух предложениях, что такое фотосинтез."
node src/cli.mjs gemini models --json
```

For `gemini`, run `node src/cli.mjs gemini auth` once, sign in in the opened
dedicated window, then `gemini models/ask/code`. `gemini models --glic` is a
diagnostic menu (Carbon lock + reasoning levels); `gemini ask/code --glic` and
`--reasoning` are intentionally rejected because the Glic chat channel is not
usable in the dedicated profile. Never sign in to the AI Mode auth profile.

`ask`/`chat`/`agent` require a valid `.gagent/cookies.json` from
`node src/cli.mjs auth`; `ask --browser` uses its own Chrome profile.
Do not sign in to the AI Mode auth profile.
