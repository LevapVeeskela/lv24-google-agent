# LV24 Gemini swarm: agents, `/swarm`, `/review`, `/verify`

Swarm = the parent session splits a task into packages with disjoint file zones,
delegates each package to a native subagent in **one** model turn, then reviews,
merges and verifies the reports itself.

This page is the contract. Files live in the profile and are synced into
`GEMINI_CLI_HOME/.gemini` by the launcher (`docs/lv24-gemini-cli.md`).

## Files

```
profiles/lv24/.gemini/
  agents/lv24-explorer.md     read-only mapping
  agents/lv24-reviewer.md     read-only critique
  agents/lv24-verifier.md     read-only checks with shell
  agents/lv24-implementer.md  scoped edits
  commands/swarm.toml         /swarm <task>
  commands/review.toml        /review <files or diff range>
  commands/verify.toml        /verify [scope] (parallel review + test gate)
  policies/lv24-autonomous.toml  autonomous permissions for main and subagents
```

Agent names are slugs and also the tool names the parent calls. Custom agents are
Markdown with YAML frontmatter (`name`, `description`, `kind: local`, `tools`,
`model: inherit`, `temperature`, `max_turns`, `timeout_mins`); the body is the
system prompt. Tool names must match the CLI: `read_file`, `grep_search`, `glob`,
`list_directory`, `read_many_files`, `write_file`, `replace`,
`run_shell_command`, `web_fetch`, `google_web_search`, `activate_skill`.

## Contract

1. **Plan first.** The parent names real files, prints a package table and assigns
   each package a disjoint file zone. Default 2 packages, maximum 4. Below 2 only
   for a single-file one-liner, and it says why.
2. **Same-turn fan-out.** One `invoke_agent` call per package, all in the same
   assistant message. The scheduler batches contiguous parallelizable tool calls
   from one model turn, so these agents start together. One agent per turn is a
   serialized swarm, not a swarm.
3. **Narrow worker scope.** Each worker gets: owned files, the task in one or two
   sentences, what not to touch, prohibitions, and the report shape.
4. **No worker integrates.** Workers never `git commit`/`push`/`add`, never
   `mem_save`, never install dependencies, never exceed their zone. The parent
   commits only when the user asked for a commit.
5. **Parent review.** Every report is a claim: the parent checks the diff and the
   cited evidence, merges, then runs tests, typecheck and lint itself.
6. **Honest report.** Per package: done / partial / blocked, files, evidence,
   deviations, then blockers and the next action.

## Usage

```text
/swarm Add a per-request byte counter to gateway/server.mjs and cover it in test/gateway.test.mjs
```

Expected shape: a package table (e.g. P1 `gateway/server.mjs`, P2
`test/gateway.test.mjs`, or a single implementer plus an independent verifier),
then two `invoke_agent` calls in one turn, then a review with per-package outcomes.

Read-only research swarm:

```text
/swarm Map how the gateway serializes tool schemas and where the prompt budget is trimmed; no edits.
```

Implementation plus independent verification (recommended floor):

```text
/swarm P1: implement X in src/foo.mjs. P2: independently verify it with tests and report evidence.
```

Review and parallel commit-readiness verification:

```text
/review src/gemini.mjs
/review diff master...HEAD -- gateway/ test/
/verify
/verify gateway/ test/gateway.test.mjs
```

Agents are tools, not `@mentions`: ask the parent to call `invoke_agent` with
`agent_name` and `prompt`. The parent picks the agent by job; there is no
`@lv24-...` syntax in this CLI.

## Parallelism model and cost

- Subagents have isolated contexts, so their exploration does not bloat the parent
  transcript. They do not have their own model backend: the web gateway is one
  Chrome tab with a FIFO queue.
- Model turns are therefore serialized across the whole swarm; only tool work
  overlaps. A wave of N workers costs about the sum of their model turns plus the
  parent's planning and review turns, not the maximum of the two.
- Approximate unit of work: one model turn = one serialized gateway request. A
  4-package wave with 10 turns per worker is roughly 40 queued model requests
  before parent review. Budget packages by turns, not by wall clock.
- Keep N at 2-4 and worker prompts short: the gateway budgets the serialized prompt
  at 100K chars (a DOM probe held 308K, but long prompts add latency and reduce
  JSON tool-call reliability).
- Subagents cannot call subagents (CLI recursion guard); the parent is always the
  orchestrator. A worker that needs another specialist reports the need back.

## Verifying the fan-out actually ran in parallel

1. Look at the parent turn: the `invoke_agent` calls must be rendered as one
   contiguous batch after a single model turn. If each agent appears only after
   the previous agent finished, the parent dispatched across turns.
2. Check the gateway log for that turn: one request with a parsed call count equal
   to N. N requests with one call each means one worker per turn.
3. Compare agent start times: workers from one batch start within the same second
   and run concurrently; a serialized run starts worker 2 only after worker 1
   reaches `agent_end`.
4. Confirm isolation: each worker's report must reflect only its own zone; a
   worker citing files outside its zone is a scope leak to fix, not a success.

Without the gateway log, use a read-only smoke: `/swarm` two explorer packages
that each map a different folder and ask both for `path:line` evidence; overlapping
work or sequential start times reveal a broken fan-out.

## Troubleshooting

- **Agents missing**: the profile was not synced, the folder is untrusted, or the
  frontmatter is invalid. Check `/agents`; project-level agents load only from a
  trusted root, user-level agents from `~/.gemini/agents/`.
- **Workers edit the same file**: the split was wrong. Stop, reassign the file to
  one owner, re-dispatch the other package with a narrowed zone.
- **Empty or vague report**: re-dispatch that package alone with a tighter scope
  and an explicit output format; do not retry the whole wave.
- **One worker blocks the wave**: collect the partial diff, report it as blocked,
  and continue with the packages that do not depend on it.
- **Tool name rejected**: use only names from `tool-names.ts`
  (`read_file`, `replace`, `run_shell_command`, ...). A misspelled tool fails
  frontmatter validation for the whole agent.
