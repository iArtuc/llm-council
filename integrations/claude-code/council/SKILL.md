---
name: council
description: Consult the LLM council (codex, Gemini via agy, local Ollama models) for independent opinions plus a synthesized verdict. Use when the user types "/council <question>", asks to "ask the council", wants a second opinion from other models on a decision, plan, design or diff, or says "/council review" about the current changes.
---

# /council — ask the LLM council

The council runs several headless model CLIs on the user's own subscriptions and
local Ollama models. They answer independently, rank each other anonymously,
optionally debate, and a chairman writes one verdict that keeps the disagreements.
A run takes **minutes** and spends real subscription quota, so run it once per
request. Do not run it in a loop or "just to check".

## Locate the CLI

Run the council from the repo checkout, but keep the user's cwd (so `--file`
paths and `git diff` work):

<!-- entrypoint: launcher -->
```bash
COUNCIL_REPO="${COUNCIL_REPO:-$HOME/ai/llm-council}"
COUNCIL=("$COUNCIL_REPO/node_modules/.bin/tsx" --tsconfig "$COUNCIL_REPO/tsconfig.base.json" "$COUNCIL_REPO/packages/cli/src/index.ts")
```

`--tsconfig` points tsx at the council's own config, so the reviewed project's `tsconfig.json` (found from the
user's cwd) is not applied to the council's sources.

If `$COUNCIL_REPO/node_modules` is missing, tell the user to run `pnpm install`
in the repo. Do not install it yourself.

## Check the workspace policy first

Before any run, execute `"${COUNCIL[@]}" workspace policy` from the user's cwd.

- Exit code 2, or a `Cannot verify workspace policy` line: stop and report it. Do not run the council.
- `--local-only`: use only `--no-profile --members local-qwen --chairman voted` (the quick path too;
  leave `--members` otherwise unchanged and never add a hosted member). Exception, the recheck path:
  pass no `--chairman` (recheck rejects it) and no `--no-profile` (recheck never applies a profile);
  let the CLI pick the eligible local member, or pass only `--members local-qwen`.
- `--no-save`: pass `--no-save` and `--json`. A diff review preview takes both (`--preview --json` prints the
  JSON plan); a `--file` preview still prints text and never takes `--json`. A one-local-member diff review is now `solo_review`
  (exit 0, findings in the JSON); other single-member runs still exit 3 with `--format pr`, so keep
  `--json`. Render the result inline from the JSON: the verdict and findings, the `soloReview` text and
  findings labelled as one reviewer's, or `singleMemberAnswer.text` labelled as one model's answer, not a
  council verdict. Never point at a saved run (`council log`, `follow`): there is none.
- `ask_council` (MCP) and the web surface refuse while any policy exists, so use this CLI path. `review_diff` on a `council mcp --worktree <dir>` server applies that worktree's policy.

## Pick the mode

| User intent | Mode | Artifact |
|---|---|---|
| A question or open problem | `ask` | none |
| "Should we X or Y?", a choice | `decide` | optional |
| "Tear this apart", find problems | `critique` | required |
| "Review this", strengths + weaknesses | `review` | required |

`/council review` with no file means: review the current changes with
`"${COUNCIL[@]}" review --diff ...` (staged + unstaged tracked changes),
`--base <branch>` when the user names a branch, `--staged` for the index only, and
`--path <file>` (repeatable) to scope. Run `--diff --preview` first to check the
size: it prints the files and `size: <n> / 24000` and spends nothing. The artifact is
capped at 24,000 characters; if the diff is bigger, ask which files matter and pass
`--path`. Never cut it silently. `--diff` does not read stdin.

To give reviewers a contract or spec as reference, add `--context-file <path>` (repeatable, working-tree
files). The patch and the contract share the 24,000-character cap. The contract is reference material:
findings and coverage come from the patch only. Preview first (it prints a JSON plan with a `fingerprint` and sends
nothing), show the user who gets what and whether it is saved, then run the same command with `--require-fingerprint`
and the hash the preview printed in place of `--preview --json`. If the fingerprint no longer matches the run exits 4
and calls no model: preview again instead of retrying.

<!-- entrypoint: contract-preview -->
```bash
"${COUNCIL[@]}" review "Check the sync contract" --diff --context-file "docs/sync contract.md" --no-profile --members codex,gemini,local-qwen --chairman voted --preview --json
```

<!-- entrypoint: contract-review -->
```bash
"${COUNCIL[@]}" review "Check the sync contract" --diff --context-file "docs/sync contract.md" --no-profile --members codex,gemini,local-qwen --chairman voted --require-fingerprint sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

The hash above is a placeholder shape; use the one the preview printed. Keep every other argument identical between
the preview and the guarded run, including the ones the workspace policy check above adds (`--no-save`, `--members`):
they are part of the fingerprint. The guarded run also takes `--json` or `--format pr`. The workspace policy check
still runs first, and its overrides (`--local-only`, `--no-save`) apply to these examples too. A preview is read-only,
so pass `--include-preview-text` only if the user wants to see the exact opening prompt.

For a diff review, present the result's findings as `path:line` with severity (they are
checked against the patch; dropped ones are only counted), and offer the user the
paste-ready PR comment: `"${COUNCIL[@]}" log <runId> --format pr` (or run with
`--format pr` instead of `--json`; it can't be combined with `--json`). In a `--no-save`
workspace there is no saved run: write the PR comment from the JSON instead.

## Recheck path (`/council review --recheck <run-id> <n|1,3|all>`)

After the user fixed some findings of a saved diff review, check them in at most one model call:
first `"${COUNCIL[@]}" review --recheck <run-id> --finding <spec> --preview` (spends nothing; show the
findings, pinned base, evidence size and member), then the real run with `--json`. Report each row as
`#n status path` with its reason and cited line, and say the status is one model's judgement, not a
test run. Exit `0` all resolved, `3` some `still_present` or `cant_tell`, `1` the member failed, `2` a
refusal (print its message). It needs the run id and the same workspace; it never reads stdin.

## Quick path (`/council quick <question>`)

For a fast second opinion, run a single pass: every member answers once, one chairman
call synthesizes, no ranking or debate, effort `low`, 120 s hard deadline. Use a Bash
timeout of about 3 minutes (`180000` ms).

```bash
"${COUNCIL[@]}" "<question>" --quick --members codex,gemini --deadline 120 --chairman codex --json < /dev/null
```

The same pass over the working-tree diff (no question, no stdin):

<!-- entrypoint: quick-review -->
```bash
"${COUNCIL[@]}" review --diff --quick --deadline 120 --no-profile --members codex,gemini --chairman codex --json
```

Exit codes (every run): `0` verdict. `3` no verdict but at least one member answered
(deadline hit or the chair failed): report `error` and the `answers`, clearly labelled
as having no verdict, and never invent one. If the JSON has `cutoffMembers`, those members
missed the answer cutoff (the chair reserve) and are not in the verdict: say so.
`council follow` picks the newest run from the current workspace only (`--run <id>` for
anything else). `1` nothing usable. `2` bad flags.
`--chairman voted` is not used here: there is no ranking to vote on.

## Decide, and one-reviewer diff review

A `decide` run with a file artifact:

<!-- entrypoint: decide-hold -->
```bash
"${COUNCIL[@]}" decide "Ship the sync migration now or wait?" --file docs/rollout.md --no-profile --members codex,gemini,local-qwen --chairman voted --json
```

Report the actual `Recommend` or `Hold` (`verdictSections.disposition`), then
`verdictSections.decidingConstraint` and `verdictSections.evidenceThatWouldChangeIt`, each labelled
"unavailable" when missing. Never turn a `Hold` into a recommendation. A short `Hold` report (exit 0):

> **Hold.** Wait for the staging drill before shipping the sync migration.
> Deciding constraint: rollback must complete within ten minutes, and nobody has shown it does.
> Evidence that would change it: a timed staging drill that rolls back inside ten minutes, with a clean
> reconciliation report.

With exactly one usable member, a diff review is a single reviewer's result:

<!-- entrypoint: solo-review -->
```bash
"${COUNCIL[@]}" review --diff --no-profile --members codex --json
```

To review a new file that is not staged yet, name it and opt in. `--include-untracked --path <file>` (1 to 32
literal root-relative files, worktree diff only, `review` or `critique`) reads the named untracked files into the patch as
new-file additions. Nothing is staged or written to the index. Ignored, binary, non-UTF-8 and oversize files are refused;
use `--context-file` for reference material. A recheck of such a review reads the file again; `follow` reuses the saved snapshot.

<!-- entrypoint: untracked-review -->
```bash
"${COUNCIL[@]}" review --diff --include-untracked --path src/new.ts --no-profile --members codex --json
```

Report `soloReview.memberId`, its text and its grounded findings as one reviewer's result, not a council verdict.

## Run it

Defaults for a call from inside Claude Code:

- `--members codex,gemini,local-qwen`: leave `claude` out. You already are the
  Claude voice, and a nested `claude -p` spends the same subscription. Add
  `claude` only if the user asks for it.
- `--chairman voted`: the default chairman is `claude`, which isn't running.
- `--json`: machine-readable output. Runs are saved to `~/.council/runs` (so
  `council follow` works); add `--no-save` if the user doesn't want that.
- Close stdin when there's no artifact (`< /dev/null`). Otherwise the CLI waits 2s
  for stdin data before ignoring it.
- Use a 10-minute Bash timeout (`600000` ms), or run in the background for long
  `--effort high` or debate runs.

```bash
# question / decision
"${COUNCIL[@]}" decide "Postgres or SQLite for the sync service?" \
  --members codex,gemini,local-qwen --chairman voted --json < /dev/null

# review the working-tree diff
"${COUNCIL[@]}" review --diff "Focus on correctness and edge cases" \
  --members codex,gemini,local-qwen --chairman voted --json < /dev/null

# critique a file
"${COUNCIL[@]}" critique "Is this plan sound?" --file docs/plan.md \
  --members codex,gemini,local-qwen --chairman voted --json < /dev/null
```

For several files, first run `"${COUNCIL[@]}" review --file a --file b --preview`, show the
user the exact paths and sizes, then run with the same `--file` list. If it is over 24,000
chars, ask which files to drop; never cut one. `--file` doesn't read stdin, and file reviews
have no findings block.

Useful extras: `--effort low|medium|high|xhigh|max` (default high for
critique/decide, medium for ask/review), `--rounds 0` (skip debate, faster),
`--rounds 1` (force one debate round). The claude and codex members run without the user's personal plugins and
config by default; `COUNCIL_NEUTRAL=0` loads them.

Exit code 1 with "Council failed: no working member CLIs" means no member CLI is
installed or signed in. Run `"${COUNCIL[@]}" doctor` and show the user the result.
When only one member answers, the output is `Single-member answer (<id>)` (`outcome:
"single_member_answer"` in the JSON): that is one model's answer, not a council verdict.

## Read the result

stdout is one JSON transcript:

- `verdict`: the chairman's synthesis (in judgment modes it starts with `## Verdict`)
- `verdictSections.contention`, `verdictSections.dissent`: where members disagreed, and the strongest minority view
- `leaderboard`: `[{memberId, points, firstPlaceVotes}]`, best first (empty with fewer than 3 members)
- `answers`: each member's final answer, keyed by member id
- `errors`: members that failed (`kind`: timeout / exit / empty / parse / invalid / cancelled)
- `usage`, `stageTimings`: time per stage, plus tokens per member where the CLI reports them
- `outcome`: `council_verdict` | `single_member_answer` | `solo_review` | `no_verdict` | `failed` | `cancelled`
- `singleMemberAnswer`: `{memberId, text}` when `outcome` is `single_member_answer`
- `soloReview`: `{memberId, text}` when `outcome` is `solo_review`; its `findings` are in the top-level `findings`
- `error`: set when there is no verdict and no single-member answer

## Report back

1. The verdict, condensed. Keep its recommendation, don't rewrite it.
2. Contention and dissent, if present. These are the reason to ask a council.
3. One line on who took part and the leaderboard, plus any member that failed and why.
4. Total wall-clock from `stageTimings`.

Make clear which parts are the council's view and which are your own. If you
disagree with the verdict, say so separately. Branch on `outcome`; never invent or
"fill in" a verdict when `verdict` is null:

- `council_verdict`: report as above.
- `single_member_answer`: report `singleMemberAnswer.text`, labelled with its
  `memberId`, and say it is one model's answer, not a council verdict.
- `solo_review`: report `soloReview.text` plus the findings, labelled as one reviewer's review
  (`soloReview.memberId`), not a council verdict.
- `no_verdict`: report `error` and say the members answered but no verdict was
  reached; summarize the completed `answers` as individual answers, each labelled.
- `failed` / `cancelled`: report `error`.

## Privacy

A workspace policy (`council workspace policy`) can force local-only members and no saved
run records; follow it as above. Otherwise the question and artifact go to every member's provider (OpenAI for codex, Google
for agy) and, unless you pass `--no-save`, to `~/.council/runs/`. Before sending
code or documents that might hold secrets or confidential data, check with the
user first.
