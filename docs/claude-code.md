# Claude Code and MCP

[← Back to the README](../README.md)

Use the council from inside Claude Code or any other MCP client.

- [Claude Code skill (/council)](#claude-code-skill-council)
- [MCP server (council mcp)](#mcp-server-council-mcp)

## Claude Code skill (`/council`)

`integrations/claude-code/council/SKILL.md` lets Claude Code consult the council
from inside a session: `/council should we split this service?`, or
`/council review` on the current diff. It runs the CLI from this checkout with
`--json`, leaves the `claude` member out by default (you're already talking to
Claude, and nesting would spend the same subscription), uses a voted chairman, and
summarizes the verdict, contention and dissent.

Install it yourself, as a user skill (symlink, so it follows the repo):

    mkdir -p ~/.claude/skills
    ln -s "$PWD/integrations/claude-code/council" ~/.claude/skills/council

It finds the repo at `~/ai/llm-council` by default. Set `COUNCIL_REPO` if your
checkout lives elsewhere, and run `pnpm install` here first.

## MCP server (`council mcp`)

`council mcp` serves the council over stdio as an MCP server (official TypeScript SDK
v2, `@modelcontextprotocol/server`) with two tools:

    ask_council(question, mode?, artifact?, members?, effort?, rounds?, chairman?, quick?, noSave?)
    preview_council(members?)

`noSave: true` keeps the run out of `~/.council/runs` (council's own history only, not what
each provider retains). `preview_council` runs the same readiness check as `ask_council` (no model call,
no save) and returns `Readiness for <tool>`, `Available: <ids>` plus `Skipped <id>: <reason>` lines and
`requestedMembers`/`usableMembers`/`skippedMembers`/`localChecks`; "available" means the CLI answers
`--version`, not that auth or the model works. `targetTool` is `review_diff` on a worktree-bound server, else
`ask_council`; `askCouncilBlocked` says whether a workspace policy on the account disables `ask_council`
(then `askCouncilBlock {code, message}` and a disabled line; unbound, the first line reads `Readiness for
ask_council (policy-blocked)`). `ask_council` accepts one member, returns
`outcome`, `skippedMembers` and `stageFailures` in its structured content, and a single
answer is reported as `single_member_answer`.

`quick: true` runs a single pass (answers + one chairman call, effort `low`, 120 s
deadline; `rounds` ignored, `chairman: "voted"` means the default chairman). A quick run
that has answers but no verdict returns an error result listing the completed answers.

It returns the verdict text followed by the `── usage ──` summary, plus structured
content (`runId`, `chairman`, `verdict`, `verdictSections`, `leaderboard`,
`failedMembers`, `usage`, `stageTimings`). While it runs it sends a progress
notification per stage and per member result, if the client asked for progress.
At most 4 runs are active per server; another call while 4 are running is rejected
as busy. Cancelling the tool call kills the member CLIs. Runs are saved to `~/.council/runs`
like CLI runs: a generic `ask_council` record has no workspace metadata; the bound tools' records (`review_diff` and the `recheck_diff` child) do. Nothing goes to stdout except the protocol; diagnostics go to stderr.

### `review_diff` (`council mcp --worktree <dir>`)

With `--worktree <dir>` the server also registers

    review_diff(selector?, base?, paths?, mode?, members?, quick?, rounds?, deadline?, noSave?, includeUntracked?, contextFiles?, question?, preview?, requireFingerprint?, includePreviewText?)

`<dir>` (relative to the launch cwd) must be inside a Git worktree; it is bound to that
worktree's top level, printed once on stderr (`council mcp: bound to worktree <root>`), and
re-checked on every call. A bad `--worktree` (or any other argument beside it) exits 2 before
stdio starts. The tool captures the diff itself (`selector`: `worktree` default, `staged`, or
`base` with `base`; `paths` are up to 32 literal root-relative files), applies that worktree's
workspace policy, runs the council from the worktree (solo review for one usable member) and
saves an ordinary run (`council review --recheck` works on it). `includeUntracked: true` (worktree selector, with `paths`)
also reviews the named untracked files as new-file additions, never staged; refusals keep their codes (`CAPTURE_REFUSED`,
`DIFF_TOO_LARGE`, `NO_TEXT_HUNKS`) and `INVALID_INPUT` covers the wrong selector, missing or duplicate paths. `contextFiles` (up to 32 ordered literal root-relative
paths, working-tree copies, reference only, read cancellably) rides beside the patch under the CLI's size and containment
rules, and `question` (optional) steers the reviewers. `rounds` is `"auto"` (default) or 0..5; with three or more usable members
`rounds: 0` still ranks and only skips debate. `deadline` (10..3600 s) is a wall-clock limit for any shape: quick defaults to 120 s,
a full review has none. `preview: true` prepares the plan, calls no model and saves nothing,
and returns the preview object described under `--context-file` in `structuredContent` (also `status: "blocked"` with its
`blockers`; `includePreviewText: true` adds the exact opening prompt). `requireFingerprint` runs only if the re-prepared plan
has that fingerprint, else the call fails with `code: "FINGERPRINT_MISMATCH"` plus `expected` and `actual`, with no model
call and nothing saved. `preview` with `requireFingerprint` is `INVALID_INPUT`. The structured result has
`outcome`, `runId`, `saved`, `verdict`, `findings` (1-based `id`), `droppedCount`,
`findingsStatus` (`parsed`/`parse_error`/`unavailable`), `findingsResultStatus` (the five values above), `selector`, `baseSha`, `headSha`,
`coverage`, `policy`, `skippedMembers`, `usage` and more. `coverage.status` is `known` (with
`files[].findings`: `null` when findings were unparsed or unavailable, `0` for a parsed zero) or `unknown`;
binary-only paths appear only under `coverage.omitted`, never in `coverage.files`. Failures are `isError` with
`structuredContent.code`: `INVALID_INPUT`, `BUSY`, `WORKTREE_UNAVAILABLE`, `POLICY_UNVERIFIABLE`,
`POLICY_REFUSED`, `FINGERPRINT_MISMATCH`, `CONFIG_INVALID` (an unparseable ordinary `OLLAMA_HOST` with a local member selected;
`preview_council` uses it too), `CAPTURE_REFUSED`, `DIFF_TOO_LARGE`, `NO_TEXT_HUNKS`, `FAILED`, `NO_VERDICT`.
A run result over 262,144 bytes comes back as a partial summary instead of an error: its first line is `Partial review result`
(with the `FAILED:`/`NO_VERDICT:` prefix kept), and it carries `saveStatus` (`saved`/`no_save`/`save_failed`/`cancelled`), `recovery`,
clipped prose, coverage totals, as many findings as fit in priority order with their original ids (gaps are possible) and
`truncation` counts. The saved record keeps everything, and `recheck_diff` ids still index the saved list (`"all"` is the full
list). `RESULT_TOO_LARGE` stays for an oversized preview. It shares the limit of 4 active runs with `ask_council`; `ask_council` still
refuses while any policy exists.

Also registered with `--worktree`:

    recheck_diff(runId, findings, member?, noSave?)

The MCP form of `council review --recheck`, for the fix loop in place: `review_diff`, fix, `recheck_diff`. `runId` is a saved
`review_diff` run of this same worktree; `findings` is `"all"` or 1 to 128 finding ids (the `id`s `review_diff` returned,
deduplicated). It uses the CLI's shared operation: the same member choice, evidence, 24,000-char cap, at most one low-effort
call (none when every row settles from the capture), and the same rows and citations (a citation must lie in the finding's matched change region; unmatched findings settle `cant_tell` with a `reasonCode`, and rows carry their `region`). A 120 s deadline starts when the call
gets a slot (the four active-run slots are shared with the other tools); a client cancel or the deadline stops Git, the
readiness check and the model and writes nothing. Once the rows are complete they are saved even if the deadline fires
during the save. Result: `parentRunId`, `runId` (the saved child, or `null`), `saved`, `member`, `baseSha`, `headSha`,
`rows`, `diagnostics`, `usage`, `warnings`. `still_present` and `cant_tell` are successful results. `noSave` (or a policy
that blocks saving) writes no child; a failed save keeps the rows and adds a warning. Errors are `isError` with
`structuredContent.code`: `INVALID_INPUT`, `BUSY`, `WORKTREE_UNAVAILABLE`, `POLICY_UNVERIFIABLE`, `POLICY_REFUSED`,
`PARENT_NOT_FOUND`, `INVALID_PARENT`, `COVERAGE_UNKNOWN`, `CAPTURE_REFUSED`, `EVIDENCE_TOO_LARGE`, `CANCELLED`,
`DEADLINE_EXCEEDED`, `FAILED`, `RESULT_TOO_LARGE`. Responses carry no raw patch and no provider stderr. Known limits: a
`review_diff` run that was not saved (`noSave`, or a no-save policy) cannot be rechecked (`PARENT_NOT_FOUND`), and legacy
parents with unknown coverage are refused (`COVERAGE_UNKNOWN`), as on the CLI.

**The review loop.** Preview, run guarded by the preview's fingerprint, fix, recheck. Each fence is one tool call
(`$FINGERPRINT` and `$RUN_ID` stand for values from the earlier results). First the preview, which calls no model and saves nothing:

<!-- entrypoint: mcp-review-preview -->
```json
{"name":"review_diff","arguments":{"selector":"worktree","paths":["src/sync.ts"],"members":["codex","gemini","local-qwen"],"rounds":0,"deadline":300,"preview":true}}
```

Continue only on `status: "ready"`. Read `callBudget` (the ceiling is 12 calls for three usable members) and copy `fingerprint`.
Then run the same request guarded, with `requireFingerprint` instead of `preview`; a mismatch spends and saves nothing:

<!-- entrypoint: mcp-review-guarded -->
```json
{"name":"review_diff","arguments":{"selector":"worktree","paths":["src/sync.ts"],"members":["codex","gemini","local-qwen"],"rounds":0,"deadline":300,"requireFingerprint":"$FINGERPRINT"}}
```

Check `saved: true` first: only a saved run can be rechecked. If the review returned no findings, stop here: there is nothing to recheck
(`INVALID_PARENT`). Otherwise, after you fix the code, recheck by the id of the finding you fixed (`1` below is a placeholder; the ids are
positions in the full saved list, also when a partial result has gaps; `"all"` means the full list):

<!-- entrypoint: mcp-review-recheck -->
```json
{"name":"recheck_diff","arguments":{"runId":"$RUN_ID","findings":[1]}}
```

`still_present` and `cant_tell` are valid rows, not errors. The parent run is never changed; the child is a new saved record.
With `noSave: true` on both review requests the preview and the run are valid but the recheck fails with `PARENT_NOT_FOUND`,
before any readiness check or generation; a no-save policy or a failed save does the same. `noSave` on the recheck alone only
suppresses the child.

To add it to Claude Code (nothing registers it for you; run `pnpm install` here first and set
`COUNCIL_REPO` to this checkout). User scope exposes only the generic tools (`ask_council`,
`preview_council`) from any directory:

<!-- entrypoint: mcp-user -->
```bash
claude mcp add --transport stdio --scope user council -- "$COUNCIL_REPO/node_modules/.bin/tsx" --tsconfig "$COUNCIL_REPO/tsconfig.base.json" "$COUNCIL_REPO/packages/cli/src/index.ts" mcp
```

To get `review_diff` too, run this from the reviewed project's root. It binds that one checkout:

<!-- entrypoint: mcp-local -->
```bash
claude mcp add --transport stdio --scope local council -- "$COUNCIL_REPO/node_modules/.bin/tsx" --tsconfig "$COUNCIL_REPO/tsconfig.base.json" "$COUNCIL_REPO/packages/cli/src/index.ts" mcp --worktree "$PWD"
```

The registration holds absolute paths for this machine and this checkout, so it is not shareable.
Local scope keeps it in your own Claude Code config (`~/.claude.json`), under this project's path, and
out of the repository. Register it again from every other worktree or clone you want to review: a copied
registration keeps the original `--worktree`, so `review_diff` would review that other checkout (or the
server fails to start if it is gone).

The `.mcp.json` alternative (`--scope project`) writes the same server to the project root (replace both
paths with real absolute ones). Keep that file out of version control (add it to `.gitignore`), and don't
copy it between worktrees:

<!-- entrypoint: mcp-json -->
```json
{"mcpServers": {"council": {"type": "stdio", "command": "/home/me/llm-council/node_modules/.bin/tsx", "args": ["--tsconfig", "/home/me/llm-council/tsconfig.base.json", "/home/me/llm-council/packages/cli/src/index.ts", "mcp", "--worktree", "/home/me/project"]}}}
```

Check with `/mcp` that `review_diff` is listed (a `.mcp.json` server needs Claude Code's project approval first).
`--tsconfig` keeps tsx from picking up the reviewed project's own tsconfig.

Call `tsx` directly, not `pnpm council mcp`: pnpm prints a script banner on stdout,
and that corrupts the stdio protocol. Notes:

- A council run takes minutes. If Claude Code times out the tool call, raise its MCP
  tool timeout (e.g. `MCP_TOOL_TIMEOUT=1200000 claude`).
- Inside Claude Code, pass `members` without `claude` (e.g. `["codex","gemini","local-qwen"]`)
  and `chairman: "voted"`, as the `/council` skill does: a nested `claude` call spends
  the same subscription.
- Each call spends your CLI subscriptions, like `pnpm council`.
