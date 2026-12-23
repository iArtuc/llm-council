# Command line guide

[← Back to the README](../README.md)

Every command and option, with the exact rules. New here? Start with the [README](../README.md).

- [CLI Examples](#cli-examples)
- [Modes & artifacts](#modes--artifacts)
- [Decision log & follow-up](#decision-log--follow-up)
- [Profiles](#profiles)
- [Timeouts](#timeouts)
- [Interactive mode](#interactive-mode)
- [Web](#web)

## CLI Examples

### Basic usage

```bash
# Simple question, default roster (claude, codex, gemini, local-qwen)
pnpm council "What's the capital of France?"

# Question with a specific mode
pnpm council ask "Recommend a Python async pattern"
pnpm council critique --file proposal.md
pnpm council review --file report.md
pnpm council decide "Should we migrate to TypeScript?"
```

### Choose members

```bash
# Use only Claude and local-qwen (skip the cloud models)
pnpm council "..." --members claude,local-qwen

# Use all reasoning models for deep analysis
pnpm council "..." --members claude,codex,local-deepseek

# Use just one member (still runs stages, just one voice)
pnpm council "What's 2+2?" --members claude

# Use all available models
pnpm council "..." --members claude,codex,gemini,local-qwen,local-deepseek,local-gemma

# Mix cloud and local, emphasize local diversity
pnpm council "..." --members claude,local-qwen,local-deepseek,local-gemma
```

### Debate & consensus

```bash
# No debate: answer → rank → chairman (faster; `--quick` also skips ranking)
pnpm council "..." --rounds 0

# Auto debate: add one debate round only if members disagree
pnpm council "..." --rounds auto

# Fixed debate: always do 2 rounds of discussion
pnpm council "..." --rounds 2

# Maximum debate: 5 rounds of back-and-forth
pnpm council "..." --rounds 5
```

### Effort & reasoning

```bash
# Fast, simple answers (low effort)
pnpm council "Which OS is best?" --effort low

# Balanced (medium effort, default for ask/review)
pnpm council "Explain recursion" --effort medium

# Deep analysis (high effort, default for critique/decide)
pnpm council "Redesign our auth system" --effort high --rounds 2

# Maximum reasoning for a one-off hard call (slow, quota-hungry)
pnpm council decide "Monorepo or polyrepo for the new platform?" --effort max

# Let reasoning models think hard
pnpm council "Prove the Collatz conjecture" --effort high --members local-deepseek
```

### Work with artifacts

```bash
# Review a file
pnpm council critique --file architecture.md
pnpm council review --file code-draft.ts "focus on error handling"

# Pipe from stdin
cat deployment-plan.md | pnpm council decide "Is this safe?"
echo "GET /api/users/:id" | pnpm council review "security review"

# Large artifact (up to 24k chars)
pnpm council "Summarize" --file huge-spec.md --effort low

# Decide on artifact without a question (artifact is the focus)
pnpm council decide --file pricing-model.md
```

### Chairman selection

```bash
# Fixed chairman (default is claude)
pnpm council "..." --chairman codex
pnpm council "..." --chairman local-qwen

# Vote for chairman (winner of the ranking becomes synthesizer)
pnpm council "..." --chairman voted --rounds 2

# Different chairman per debate round (voted)
pnpm council "..." --rounds auto --chairman voted --members claude,codex,gemini
```

### Quick pass & deadline

```bash
# One pass: members answer once, one chairman call, no rank/debate.
# Effort defaults to low; deadline defaults to 120 s. --rounds is ignored (with a note).
pnpm council "..." --quick

# Wall-clock budget in seconds (integer 10..3600); also works without --quick
pnpm council "..." --deadline 300
```

A quick run keeps a chair reserve: the answer stage stops collecting at the deadline
minus the reserve (`--chair-reserve <s>`, quick only, 5..deadline-5; default
`min(clamp(round(deadline/4), 10, 60), deadline-5)`, i.e. 30 s of 120 s). Members still
running are killed and stderr says `cutoff: answers from a, b; c cut off after <s>s`
(`d not started` for ones still queued); `--json` and MCP `structuredContent` carry
`cutoffMembers`, and the saved `.md` lists them under Run warnings. The chair then runs on
the answers it has.

`--quick` is not in the web UI or the TUI, and `council eval --quick` is unsupported.
When the deadline fires, members are killed, the completed answers are printed and the
run is saved with the error `deadline reached after <s>s`. Profiles accept
`--quick` / `--deadline`, and the MCP tool has a `quick` argument.

### Output & persistence

A run needs only one working member. Members dropped by the preflight print
`Skipped <id>: <reason>` on stderr; members that fail mid-run print
`<id> failed in <stage> (<kind>): <message>`; both are also saved under `## Run warnings`
in the run's `.md`. When exactly one usable answer comes back, the run prints
`Single-member answer (<id>)` instead of a verdict (rank, debate and chairman are skipped;
exit `0`; `--format pr` prints nothing and exits `3`; the saved run, `council log` and
`council follow` label it as single-member). A git-diff `review` or `critique` (`--diff`) with exactly
one dispatchable member (an explicit `--members <one>`, or a roster cut to one by preflight) is
different: it makes one call with the review-eval solo prompt, checks its findings against the
captured patch, and prints `Independent diff review · one reviewer (<id>)` with the prose and the
numbered findings (outcome `solo_review`, never presented as a council verdict). It exits `0` for
usable prose (also with `--format pr`, and with empty, dropped or unparsed findings) and `1` for a
timeout, an empty reply or a reply holding only a findings block. It works with `council log`,
`follow` and `review --recheck`. The `--json` document gains `outcome`
(`council_verdict`, `single_member_answer`, `solo_review`, `no_verdict`, `failed`, `cancelled`),
`skippedMembers` and `stageFailures`. With `--json`, progress lines go to stderr and
stdout carries exactly one JSON document.

Exit codes (every run): `0` verdict, `3` no verdict but at least one member answered
(text mode ends with `── no verdict: <reason>; answers above from <ids> ──`; `--json`
and `--format pr` keep the exit code as the signal), `1` no answers, `2` bad flags,
`130`/`143`/`129` after Ctrl-C / SIGTERM / SIGHUP.

**Unranked fallback.** When a full run's first rank pass yields zero valid ballots (after the
usual repair retry) but at least two openings are usable, the council makes one extra call: a
chair weighs the opening responses in roster order, with no ranking, and debate and re-rank are
skipped even with `--rounds`. Any usable opener can chair, including a member whose ballot
failed. The call ceiling is N + 2R + 1 (N answerers, R rankers). Every surface says so: the
note `No valid ballots. Synthesizing unranked opening responses. Debate skipped.` shows in CLI
progress, the TUI log, the web ranking area and `council mcp` progress and text, and the JSON,
saved record and MCP `structuredContent` carry `rankingFallback: "no_valid_ballots"` and
`chairInputMemberIds`. A prose verdict exits `0`; a failed or findings-only chair reply is
`no_verdict` (exit `3`, nothing on `--format pr` stdout). One valid ballot stays ranked, and a
failed post-debate re-rank keeps the first ranking.

`--format pr` ends with `Contributors: <ids>` (the members whose answers reached the chair),
the chair and the run id, and a `### Warnings` list when there is something to say: the
unranked notice, preflight skips, and answer/rank/debate/chair failures as
`<id> failed in <stage> (<kind>): <one-line reason>` (escaped, clipped, never raw provider
output), plus the existing cutoff note once per member.

```bash
# Machine-readable JSON transcript (for scripting/parsing)
pnpm council "..." --json

# Skip saving to disk (for sensitive questions or testing)
pnpm council "..." --no-save

# Save to custom location
COUNCIL_HOME=/tmp/councils pnpm council "..."

# List all saved runs
pnpm council log

# Show a specific run's markdown summary
pnpm council log abc123def456

# PR comment for a diff review (progress on stderr, Markdown on stdout)
pnpm council review --diff --format pr > review.md
pnpm council log abc123def456 --format pr
```

### Recheck findings after a fix

```bash
pnpm council review --recheck abc123def456 --finding 1,3        # or: --finding 2 | --finding all
pnpm council review --recheck abc123def456 --finding all --preview   # no call, no write
```

Checks selected saved findings of a diff review against the current worktree in **at most one
model call**. It diffs the parent's pinned base commit against the worktree (committed, staged
and unstaged fixes all count), scoped to the selected paths, and asks one member (the saved chair
by default; `--members <id>` picks one) for `resolved`, `still_present` or `cant_tell` per finding.
`resolved` and `still_present` must cite a numbered line from the finding's own matched change
region (not just its file); otherwise the row is `cant_tell`. A finding with no defensible match in
the current patch settles `cant_tell` before any call, as does a removed, moved, binary or
untracked path; nearby edits are shown as `(context, not citable)`. Git diff options
(`diff.algorithm`, `diff.indentHeuristic`, `diff.context`) are not pinned, so changing them between
review and recheck can make a match fail closed as unmatched or ambiguous. When the finding's own
edit was undone (its original lines are back and the lines around them unedited), the model judges that restored code, so
restoring the original can be `resolved`; if the reviewed line only moved, or the file's other edits exceed 4,000 chars,
the row stays `cant_tell`. When nothing is left to ask, the output ends with `no model call; all
findings settled as cant_tell`, and `--preview` prints the settled rows and one of `0 calls now / 0
on execution`, `0 calls now / 0 or 1 on execution` or `0 calls now / execution refused` (over the
cap). Saved children carry `citationScope`, `calls`, `rows[].reasonCode` and `rows[].region`. Status is one model's judgement, not a test run. Exit `0` when every row is `resolved`, `3`
when any is `still_present` or `cant_tell`, `1` when the member fails or times out (120 s, no
retry), `2` for a bad command, a parent from another workspace, no usable findings, a missing base
commit, a parent whose review coverage is unknown (an ambiguous legacy record; recovered ones still
recheck), or more than 24,000 chars of evidence (select fewer findings). Accepts `--preview`,
`--json`, `--no-save` and `--members <one-id>`; no profile, council-stage, artifact or
`--format pr` flags, and it never reads stdin. The result is saved as a child record shown by
`council log`; the parent is never changed, and `council follow` skips rechecks (`follow --run
<recheck>` continues the original review). The workspace policy applies as for reviews
(`--local-only` uses loopback Ollama only; `--no-save` workspaces write nothing). Over MCP, a worktree-bound
server offers the same check as `recheck_diff` (see [Claude Code and MCP](claude-code.md)).

### Follow-up questions

```bash
# Follow up on the most recent run
pnpm council follow "What about cost?"

# Follow up on a specific past run
pnpm council follow "Rethink this" --run abc123def456

# Change the mode for a follow-up (inherited by default)
pnpm council follow "Now decide" --mode decide --run xyz

# Follow up with a smaller roster
pnpm council follow "Quick check" --members claude,local-qwen

# Follow-up with debate
pnpm council follow "Get consensus" --rounds auto --run xyz
```

### Timeouts & performance

```bash
# Use defaults (5 min grace, 90 s idle, 20 min ceiling)
pnpm council "..."

# Faster timeout for simple questions (web also allows up to 60 min)
# Note: timeout is per-member, not total run time
pnpm council "Quick fact" --effort low

# Long-running analysis (don't worry about 20 min ceiling; stream = idle resets)
pnpm council "Deep analysis" --rounds 2 --effort high --members claude,codex,local-deepseek

# Local models can take time; keep default ceiling
pnpm council "..." --members local-deepseek,local-gemma --rounds auto
```

### Diagnostics

```bash
# Check the default roster: each CLI answers `--version`, and local models are really ready
pnpm council doctor

# Check every member
pnpm council doctor --all

# Check specific members
pnpm council doctor --members claude,local-qwen
```

`doctor` follows `--members` (or `--all`) and the workspace policy, and exits 0 when every checked
member passes, 1 when one fails and 2 for an unknown member, an unreadable policy or an unusable
`OLLAMA_HOST`. Hosted members print their CLI version.

For local members `doctor` prints one line, `<id> <tag> <installed|missing|unknown>` plus a reason. It
resolves the tag (including `COUNCIL_LOCAL_MODEL` for `local-qwen`), checks that the Ollama daemon answers
`/api/tags` at the CLI's `OLLAMA_HOST` (same rules as Ollama: `host`, `host:port`, a bare IPv6 address, `http(s)://host[:port]`, and a base path such as `/ollama` is kept),
and that the tag is listed. In a local-only workspace it asks loopback `/api/status` and `/api/show`
instead, and hosted members print `- <id> excluded by workspace policy (local-only)`. It sends no
generation, pull or warm-up, and the HTTP checks share a 10 s budget. An installed model proves nothing about
privacy, speed or review quality.

CLI preflight, MCP `ask_council`, `preview_council` and web `POST /run` share one readiness check (no
generation): a not-ready member is skipped with the same `Skipped <id>: <reason>` line, reported as
`skippedMembers` (MCP structured content, the web `200` body, saved metadata). A hosted check is a CLI
`--version` probe, not proof of login. With nothing usable, MCP returns `NO_USABLE_MEMBERS` and the web `400
NO_USABLE_MEMBERS`; a malformed `OLLAMA_HOST` with a local member is `CONFIG_INVALID` (web `500`); a failed
probe is `PREFLIGHT_FAILED` (MCP); a cancel or the quick deadline during the check is `CANCELLED` /
`DEADLINE_EXCEEDED` and starts nothing. The web accepts one member (`select at least 1 member` below that) and
shows a labelled "Single-member answer" when one member is selected, ready, or gives a usable answer. `recheck_diff`
and `council review --recheck` check only the chosen member, and only when evidence has to be sent. The TUI and
review eval do not use readiness yet.

Owner handoff: before changing any default, run the free local check and compare the two review arms.

```
council doctor --members local-qwen
council eval --suite review --fixture r05,r09 --arms solo --members local-qwen --solo local-qwen --solo-wall-cap 300 --strict --yes
council eval --suite review --fixture r05,r09 --arms quick --members codex,gemini --chair codex --deadline 120 --chair-reserve 30 --strict --yes
```

Run `council doctor --members local-qwen` first. Compare defects found, clean-pass rate, wall time and
calls before changing any default. Tags, roster and defaults stay as they are until then.

### Environment & customization

```bash
# Override local-qwen's model
COUNCIL_LOCAL_MODEL=llama3.1:8b pnpm council "..."
COUNCIL_LOCAL_MODEL=neural-chat pnpm council "..." --members local-qwen

# Set a custom cache/run directory
COUNCIL_HOME=~/.my-councils pnpm council "..."

# Web server with persistence
COUNCIL_WEB_SAVE=1 pnpm web

# Personal voices: let the claude member load your plugins, hooks, CLAUDE.md,
# skills and MCP servers, and codex your ~/.codex/config.toml (neutral is the default)
COUNCIL_NEUTRAL=0 pnpm council "..."

# Keep each member call as a resumable claude/codex session (off by default, so
# council calls don't clutter `claude --resume`)
COUNCIL_KEEP_SESSIONS=1 pnpm council "..."
```

> By default the members run neutral: `claude --safe-mode --strict-mcp-config` (no
> plugins, hooks, CLAUDE.md, skills or MCP servers) and `codex --ignore-user-config`
> (so codex uses its default model, not the one in your `config.toml`). On a live run
> this cut claude's input tokens about 2.5× and its cost about 5×. Members still run in
> your working directory and can read files with their built-in tools.
> `COUNCIL_NEUTRAL=0` brings your personal setup back.

### Real-world scenarios

```bash
# Architectural review: 3 experts rank each other, then 1 debate round
# (ranking and debate need at least 3 members; with 2, the chair just combines both answers)
pnpm council critique --file new-module.ts --members claude,codex,gemini --rounds 1

# Decision-making: let them debate until consensus
pnpm council decide "Launch next week?" --file metrics.md --rounds auto

# Get a quick take from local models only (free, fast)
pnpm council "Explain JWT" --members local-qwen,local-gemma --rounds 0

# Deep research: all models, high effort, debate, reasoning model included
pnpm council "Compare microservices vs monolith" \
  --members claude,codex,gemini,local-deepseek \
  --effort high --rounds 2 --chairman voted

# Code review: fetch from file, high effort, multiple rounds
pnpm council review --file pull-request.diff "focus on security and performance" \
  --members claude,codex --effort high --rounds auto

# Iterate on a decision
pnpm council decide --file proposal.md "Should we hire?" --rounds 2
# ... read the verdict ...
pnpm council follow "What if we delayed 6 months?" --run <runId>
pnpm council follow "Now let's vote" --chairman voted --run <runId>

# No saving (sensitive), JSON output (scripting)
pnpm council "Process this secret" --no-save --json

# Local-only for privacy/offline, but still debate
pnpm council "Brainstorm features" --members local-qwen,local-gemma --rounds auto
```

### Tips

- **Members run in parallel** unless they share a concurrency group (all local Ollama models do). The CLI shows `· queued:` then `· done:` lines as they complete.
- **First output grace (5 min)** covers CLI startup, model loading, and thinking time. **Idle timeout (90 s)** resets per output chunk, so streaming models are never interrupted for being slow.
- **Debate costs time & tokens.** Use `--rounds 0` for speed, `--rounds auto` for consensus, or a fixed count for control.
- **Local models are free.** Mix them in for diversity (`--members claude,local-qwen,local-deepseek`).
- **Artifact size is capped at 24k chars.** For larger files, summarize first or excerpt the key section.
- **JSON output** is useful for CI/CD pipelines or parsing the transcript programmatically.

`--rounds` accepts `auto` or an integer `0..5`. `--chairman` is a member id or `voted`.

## Modes & artifacts

Feed the council something to review and choose how it deliberates:

    council critique --file plan.md                  # red-team a plan/doc
    council review  --file draft.md "focus on tone"  # strengths + improvements
    cat design.md | council decide "ship or wait?"   # decision from piped artifact
    council "what's the capital of France?"           # plain Q&A (default)

- **Modes:** `ask` (default), `critique`, `review`, `decide`. `critique`/`review`
  require an artifact (`--file` or stdin); `decide` needs a question or an artifact.
- **Dissent-aware verdict:** in `critique`/`review`/`decide`, the chairman's output
  is structured as **Verdict / Points of contention / Dissent** — it surfaces where
  the members disagreed and the strongest minority view instead of only consensus.
  `ask` mode stays a single answer. `decide` asks for **Verdict** (starting `Recommend:` or
  `Hold:`) / **Deciding constraint** / **Evidence that would change it** / Points of contention /
  Dissent; a hold is an ordinary verdict and exits 0.
- **Artifact** comes from repeatable `--file <path>` or piped stdin; capped at 24k chars.
  `--file` takes literal paths (no globs, no directories), kept in argument order, and only
  from inside the workspace (the git top-level, or the current directory outside git). Each
  file is framed as `=== FILE "<path>" (<bytes> bytes, <chars> chars) ===`, and the 24,000
  chars count the headers. Over the limit exits 2 with `file artifact is <n> chars including
  headers (limit 24000). Remove a --file and retry.` A single `--file` is framed and
  workspace-limited too. `--file ... --preview` prints one row per file and
  `size: <n> / 24000 (with headers)` without calling any member; a normal run prints the same
  manifest on stderr. A file that is outside the workspace, a symlink (or under a symlinked
  or nested-git directory, including one a `..` walks through), missing a directory on the
  way, changed while being read, not a regular file, binary (NUL byte), not valid UTF-8, a
  duplicate, or over 72,000 bytes fails the whole run with exit 2. `pnpm council` (also via
  `pnpm --dir <council>`) runs in the directory you invoke it from, so paths, the workspace
  and the member CLIs all use that directory. `--file` never reads stdin
  and conflicts with `--diff`/`--staged`/`--base`/`--path`; plain `follow` refuses it (with `--run` it attaches evidence to a Hold, see Decision log). File reviews get
  no findings block. Saved records keep the snapshot and a `files` manifest, and `follow`
  reuses that snapshot and says so on stderr when it had to clip or omit it.
  A stdin pipe that sends nothing within 2s is ignored, so scripts and agents that leave
  stdin open don't hang the run.
- **Git changes:** `council review --diff` reviews tracked staged + unstaged changes
  (`git diff HEAD`); `--staged` the index (`--cached`); `--base <ref>` a branch against its
  merge-base (`<ref>...HEAD`, committed changes only). `--path <p>` (repeatable, literal,
  repo-root relative) scopes it; `--preview` prints the files and `size: <n> / 24000`
  without calling any member. `--diff <ref>` equals `--base <ref>`, so a one-word question
  that matches a branch name must go before `--diff` (shell quotes don't change this). Untracked and binary
  files are listed as omitted; an oversize diff exits 2 with per-file sizes (scope it with
  `--path`). `--diff` conflicts with `--file` (see above), never reads stdin, and saved runs record
  `artifactSource` (selector, SHAs, paths, omissions).
  Diff reviews and critiques also produce `path:line` **findings**: the chairman cites
  lines of the patch, and each finding is checked against it (path, line and a verbatim
  evidence fragment must match; a line off by up to 3 is corrected). Findings that don't
  check out are dropped and reported as a count. They appear after the verdict, in the
  saved `.md`/`.json` and in `council mcp`'s structured output when present.
  Every executed diff review also records `transcript.findingsResultStatus` (also in `--json`):
  `empty` (a parsed empty list), `retained`, `partially_rejected` and `all_rejected` (validation
  dropped candidates) or `unavailable` (no result or an unreadable block). Each surface says which
  case it is: `No findings reported for the captured patch.` (only for a parsed empty list),
  `Validation rejected <N> proposed finding(s).` before the numbered rows,
  `No grounded findings were retained. Validation rejected <N> proposed finding(s).`, or
  `Findings unavailable (<reason>).`
  `--format pr` sends progress to stderr and prints only paste-ready PR Markdown on
  stdout (verdict, findings by file, files reviewed, collapsed dissent); it can't be
  combined with `--json`. Each changed file is labelled `(2 findings)`, `(0 retained findings)` or
  `(0 retained findings; 1 dropped)`; if the findings block couldn't be read the line is
  `Files in diff (findings unavailable)` with no counts, and omitted untracked/binary files
  appear as `Not reviewed`. The saved `.md` has the same lines.
  `--context-file <path>` (repeatable, literal workspace paths, kept in order) attaches working-tree
  files (a spec, the tests, a contract) beside the diff as **reference only**. It needs `--diff`,
  `--staged` or `--base`, and is refused with `--file`, plain `follow`, `--recheck`, no diff selector, and in web/TUI/eval (MCP `review_diff` takes `contextFiles`).
  Files are always the working-tree copies, even with `--staged`/`--base`. They go through the same
  capture rules as `--file`, and the patch comes first in the one shared 24k cap (frames and heading
  count); overflow exits 2 before any model call (scope the diff with `--path` or drop a `--context-file`).
  `--preview` prints the diff rows, a `context "<path>"  <bytes> bytes, <chars> chars` row per file, then
  `diff:`, `context files:` and `size: <n> / 24000 (combined)`. Findings, `Files reviewed` coverage and
  recheck evidence come from the patch only, so an attachment can never produce a finding; PR and saved
  output list the files as `Supplemental context files (reference only)`, and git omissions read `Omitted from patch`.
  **Review a new file before staging it.** `--include-untracked --path <file>...` (opt-in; 1 to 32 literal,
  root-relative paths, tracked and untracked files may be mixed) reads each named untracked file through the same
  contained reader as `--file` and adds it to the patch as an in-memory Git-style new-file section, in request order.
  Nothing is staged and no index or object is written, and every `--diff` capture now runs Git read-only (no optional locks,
  no index refresh, no lazy fetch), so `.git/index` is byte-identical afterwards. Additions count in coverage, grounded
  findings, `--preview` (`added <path> <bytes> bytes`), preview fingerprints (a same-size edit or staging the file changes
  the hash) and `--recheck` (which re-reads the file, also after staging or committing; a removed, now-ignored, empty,
  binary or unsafe path settles as `cant_tell`). `follow` reuses the saved snapshot, not the file. Deliberate limits: ignored
  files are refused (use `--context-file`); binary, non-UTF-8, symlink, nested-repo and oversize files, and a staged deletion
  recreated as a new file, are refused with a message naming the file; a lone empty file is refused with `NO_TEXT_HUNKS`;
  it is refused with `--staged`, `--base`, `--file`, plain `follow`, `--recheck`, `ask` and `decide`; unborn repositories are out of
  scope. Without the flag a named untracked file stays under `Not reviewed` and the message tells you to add it.
  **Working directory and shared capture.** Every diff-review member process (`review`/`critique` with `--diff`/`--staged`/`--base`,
  and MCP `review_diff`) now starts at the checked worktree root, also when you launch from a subdirectory. `--context-file` paths still
  resolve from where you run the command; `--path` and MCP `contextFiles` stay root-relative. Plain preview, structured preview, ordinary
  and guarded runs share one capture and one check (a patch with no text hunk is refused with `NO_TEXT_HUNKS` on every surface), and
  preparing the review counts against `--deadline`. Known limit: `ask`/`decide` with `--diff` keep the old capture path.
  **Fingerprinted preview (review/critique of a Git diff).** `council review --diff --context-file contract.md --preview --json`
  prepares the whole plan without calling any model and prints one JSON document: `schemaVersion` (1), `status`
  (`ready` or `blocked`), `fingerprint` (`sha256:` + 64 lowercase hex, `null` when blocked), `blockers`, the requested,
  policy-excluded, skipped and effective members (adapter, model tag or `provider-default`, effort), `policy`, `save`
  (whether history is written), `chair`, `shape` (`solo`/`quick`/`full`), `rounds` (the effective setting: 0 for solo, quick and
  a two-member full review), `deadlineSec`, `chairReserveSec`, `callBudget`, the
  `source` (selector, resolved SHAs, paths, omission counts, patch range, patch size), the ordered `attachments`, the
  framed `artifact` size against its 24,000 limit, and `prompts` (steering and opening-prompt sizes plus a per-stage artifact
  summary; ranking gets the first 8,000 UTF-16 units). Sizes are UTF-8 bytes and UTF-16 units, `null` when unknown. Add
  `--include-preview-text` to also get the exact opening prompt in `prompts.opening.text`; without it no artifact text is
  printed anywhere. `callBudget` is `{maxCalls, maxDebateRounds, byStage}` with `byStage` counting `answer`, `initialRank`, `debate`,
  `rerank` and `chairman` model calls: a conservative ceiling for the members that can really dispatch (every ballot retried, every
  chair attempt used), not shrunk for a short deadline; `null` when blocked, and not in the plain text preview. A blocked plan (`DIFF_TOO_LARGE`, `NO_TEXT_HUNKS`, `CAPTURE_REFUSED`, `POLICY_REFUSED`, `CONFIG_INVALID`,
  `NO_USABLE_MEMBERS`, `DEADLINE`) is printed too: exit 0 ready, 1 for no usable roster or the deadline, 2 otherwise.
  `--require-fingerprint <hash>` (instead of `--preview`; `--json` or `--format pr` are fine) re-prepares the same plan, compares
  just before dispatch and refuses with exit 4 on a mismatch (`fingerprint mismatch: expected <a>, prepared <b>` on stderr, no
  model call, nothing saved). A match runs and saves from that same in-memory plan. The fingerprint binds the exact artifact,
  steering, patch range, roster and models, effort, save decision, chair/stage settings, the call budget and the deadline (a
  fingerprint from an older version is refused), so keep every other argument
  identical between the preview and the run. Plain `--preview` stays the text report; the new flags apply only to Git-diff
  review and critique and are rejected elsewhere.
  Every new diff record stores the patch's exact character range (`artifactSource.patchRange`), and coverage
  (`Files reviewed`, `Not reviewed`) is derived from that slice alone. An older record without a range has its
  boundary recovered only when that is unambiguous; otherwise its output says
  `Coverage unknown — saved patch boundaries are unavailable.` and lists the recorded omissions.
  Findings are numbered `#1`, `#2`, ... in the review output, the PR comment, the saved `.md` and
  `council log <id>`; the number is the finding's 1-based position in the saved list.
- **Effort:** `--effort low|medium|high|xhigh|max` (default per mode: `critique`/`decide` =
  high, `review`/`ask` = medium). Maps to `claude --effort`, `agy --effort` (gemini) and
  `codex -c model_reasoning_effort`; the local models ignore it. `xhigh`/`max` are slow and
  burn quota fast; a CLI whose current model lacks a level may reject it.

## Decision log & follow-up

The CLI saves every run to `~/.council/runs/<runId>.{json,md}` (override the location
with `COUNCIL_HOME`). `--no-save`, a no-save workspace policy and cancellation suppress the save; the web UI
saves only when `COUNCIL_WEB_SAVE` is set to a non-empty value (any value, even `0`; unset or empty disables), and MCP `ask_council` and `review_diff` save unless `noSave` or a policy says
otherwise. The `.json` is the full record; the `.md` is a skimmable summary.
Saved runs keep the question, the **full artifact** and every answer on disk (files are
`0600`, owner-only). For anything sensitive, use `--no-save`.

    council log                       # list recent runs
    council log <runId>               # show one run's summary
    council log <runId> --format pr   # the run as a paste-ready PR comment
    council log <runId> --json        # the whole saved record as one JSON document
    council log --search zebra --mode decide --since 7d --member codex --limit 5
    council follow "what about cost?"            # follow up on the newest run from this workspace
    council follow "rethink it" --run <runId>    # follow up on a specific run (any workspace)
    council follow "decide instead" --mode decide  # override the inherited mode
    council follow --run <runId> --file drill.txt --context-file test-report.txt "does it meet the rollback bar?"

<!-- entrypoint: log-json -->
```bash
pnpm --silent council log abc123def456 --json
```

`log <runId> --json` prints the whole saved record as one JSON document (optional and unknown fields kept; a recheck
child shows its own `kind`, `parentRunId` and `recheck`). It exits `0` for any loadable record, a failed run or a legacy one
included. It exits `1` with empty stdout for `no such run: <id>` (absent, malformed or mismatched) or
`could not read saved run: <id>`, and `2` with empty stdout for no id, extra words, an invalid id or `--format pr`.
It makes no model call, no probe and no write, and reads the history in `COUNCIL_HOME` or `~/.council` from any directory.

A follow-up reuses the prior run's verdict (and dissent, and original artifact)
as context and runs a fresh council; it's saved as a new run linked to its
parent. By default `follow` inherits the parent's mode.

Without `--run`, `follow` only considers runs saved from the current workspace (the git
top-level, or the directory outside a repo). A bound MCP `review_diff` run saves the worktree root, so it joins
workspace-scoped follow; generic `ask_council` runs, web runs and older records have no workspace and need
`follow --run <id>`. Implicit follow skips recheck children. `--run` of a run from another workspace
that has a workspace policy is refused (follow it from its own workspace). It prints
`following <runId> (<mode>, <date>): <question>` to stderr before any member is probed,
and reuses the parent's members: a typed `--members` or an explicit `--profile` that sets
members overrides them, a default profile's members don't. Members that are no longer
registered are dropped with a note.

**Evidence for a Hold.** A `decide` run that ended in a structured `Hold` names a deciding
constraint and the evidence that would change it. When that evidence arrives, attach it:
`council follow --run <runId> --file drill.txt --context-file test-report.txt ["question"]`
(`--file` and `--context-file` are aliases here; reports are numbered R1, R2... in argument
order, and the question is optional steering). The council compares the constraint's
threshold with what the reports show and prints `Evidence assessment: satisfied | not_satisfied |
unclear (R1, ...)`, the rationale and `Updated disposition: Recommend|Hold`. Missing or
out-of-scope evidence is never `satisfied`. The result is a new run linked to the parent (the
parent is never changed), saved with the exact artifact, a report manifest and the assessment
(`--json` carries `evidenceAssessment`). Exit codes: 0 for a valid assessment, 1 when the
chair's assessment is missing or malformed (it prints `no assessment` and the chair's raw
disposition), 3 for a single-member answer or no verdict, 2 for any refusal before a member runs.
Kept limits: only a structured `Hold` parent qualifies (a Recommend, a legacy or unstructured
hold, a single-member answer or a recheck id is refused); `--run` is required; at most 32
reports; each a UTF-8 file inside the current workspace; the reports plus framing must fit the
24,000-character cap, so trim or summarize large logs first; the mode is always `decide`
(`--mode` other than `decide`, or a profile with another mode, and `--format pr` are refused).
The selected providers receive the evidence, and `--no-save` controls the council history only.

### Usage per run

After the verdict the CLI (and TUI) prints what the run cost: wall-clock per
stage, and per member the number of calls, time spent and — where the CLI
reports it — tokens and cost (claude: tokens incl. cache + API-equivalent `$`,
notional on a subscription; codex and ollama: tokens; agy: tokens on ranking and
recheck calls only):

    ── usage ──
    stages: answer 1m12s · rank 40s · chairman 35s · total 2m27s
    claude  3 calls · 2m10s · 48.2k in / 3.1k out · ≈$0.41
    codex   3 calls · 1m30s · 30.0k in / 2.0k out
    gemini  3 calls · 1m10s

The same data is in the saved `.json` (`transcript.usage`, `transcript.stageTimings`)
and the `.md` (`## Usage`). The web UI shows it as a table under the verdict.

## Profiles

Save a named configuration (mode, members, effort, chairman, rounds) once and
reuse it instead of retyping flags. Profiles are JSON under
`~/.council/profiles/<name>.json` (honors `COUNCIL_HOME`).

    council profile save quick --mode ask --members claude,local-qwen --effort low
    council profile list                          # name, saved time, summary
    council profile show quick                    # the profile as JSON
    council profile load quick -- "what is 2+2?"  # run with the saved config
    council profile delete quick                  # (asks to confirm)

**Default profile.** `council profile default quick` makes `quick` apply to every
`council` run and `follow` (`--clear` removes it; `council profile default` shows it;
the pointer lives in `profiles/.default`). `--profile <name>` picks another profile for
one run, `--no-profile` ignores the default. Precedence: typed flags and a typed mode
(`council decide ...`) > the profile > built-ins; on `follow` the parent run's mode beats
the profile's. A pointer to a missing profile exits 2 with
`invalid default profile; run 'council profile default --clear'`. It does not apply to
`eval`, `mcp` or the interactive shell. `profile load` is unchanged.

**CLI flags override a loaded profile.** Anything you pass after `profile load`
wins over the saved value, so a profile is a starting point you can tweak per run:

    # saved roster is claude,local-qwen — override it for this one run
    council profile load quick --members claude,codex,gemini -- "what is 2+2?"

The `--` separates the question from the profile name and flags (optional, but
clearest when the question could be mistaken for a flag). Profiles are a **CLI
feature** — they don't apply to the web UI, and the interactive TUI has its own
per-session slash commands instead.

## Timeouts

- **Timeouts are tiered per member:** a 5-minute grace for the first output, a
  90-second idle limit between chunks once a model starts streaming, and a hard
  ceiling (default 20 min, adjustable in the web up to 60 min). A model that
  keeps streaming is never killed for being slow; only a genuine stall trips it.
- **Live progress:** the CLI shows `queued` / `done` lines and a "still working"
  heartbeat for slow members; the web shows a per-model badge (queued → running
  with elapsed time → done/failed).

## Interactive mode

Run `pnpm council` with no arguments on an interactive terminal to enter an interactive session. This lets you deliberate iteratively: ask a question, read the verdict, follow up with clarifications or new angles, adjust your roster or mode, and repeat — all without leaving the session.

**Slash commands:**

| Command | Effect |
|---------|--------|
| `/members <id1,id2,...>` | Change the active roster (e.g., `/members claude,local-qwen`) |
| `/mode <ask\|critique\|review\|decide>` | Switch deliberation mode |
| `/effort <low\|medium\|high\|xhigh\|max>` | Set reasoning effort |
| `/chairman <memberId\|voted>` | Choose the synthesizer |
| `/rounds <0\|N\|auto>` | Set debate rounds (0 = none, N = fixed, auto = if disagreement) |
| `/file <path>` | Load an artifact from a file |
| `/clear` | Reset the session (forget prior verdict) |
| `/save` | Enable saving runs to `~/.council/runs` (default) |
| `/no-save` | Disable persistence (current run only) |
| `/doctor` | Check all member CLIs are responsive |
| `/log` | List recent saved runs |
| `/help` | Show command list |
| `/exit` | Quit the session |

**Follow-up context:** when you ask a follow-up question, the prior verdict and any artifact are automatically included as context. The council will deliberate afresh on your new question while remembering the previous answer.

**Control-C** (Ctrl+C) cancels the current run and returns you to the prompt; **Control-D** (Ctrl+D) or `/exit` terminates the session.

**Example flow:**

```
$ pnpm council
> Improve our authentication strategy in a microservices setup
[... council deliberates, shows verdict ...]
> What about federated identity?
[... council deliberates with prior verdict as context, shows new verdict ...]
> /members claude,codex,local-deepseek
> /rounds 2
> Can we reduce the complexity?
[... runs with new roster and debate config ...]
> /exit
```

## Web

    pnpm web        # then open http://localhost:4000

The server listens on loopback and answers only requests addressed to `localhost`,
`127.0.0.1` or `[::1]` (any other `Host` gets 403), so a web page that points its own
domain at your machine cannot start or read runs.

Paste an artifact (or 📎 Load file), tick which **members** to ask (all on by
default — uncheck any, at least one member is required), pick Mode/Effort, and watch the members
stream their answers, the leaderboard, debate, and the chairman's verdict live
over SSE, then a usage table (time per stage; calls, time, tokens and cost per
member). The member list is fetched from `GET /members`, so a newly registered
model appears automatically. Set `COUNCIL_WEB_SAVE` to a non-empty value (e.g. `1`) to persist web runs to
`~/.council/runs`; unset or empty disables saving (the default, since the server may be shared). Any non-empty value, even `0` or `false`, enables it.

The page keeps one run in flight at a time (Convene is disabled until it ends).
**Cancel** stops the members; a dropped connection reconnects and resumes the
same run from `Last-Event-ID` without repeating events. A run nobody watches for
five minutes is cancelled. Cancelled and failed runs are never saved; only a real
completion is (with a non-empty `COUNCIL_WEB_SAVE`), and a user cancel or an orphan abort writes nothing. A reconnect resumes within the
retained SSE window. Members the readiness check skips are listed (`skippedMembers`), and one usable member gives a labelled
single-member answer instead of a verdict.

Each start sends a random `startToken` (32 lowercase hex characters, optional for
other clients; a malformed one is `400`) with `POST /run`. Cancel pressed while the
start is still pending aborts the request and also sends `POST /cancel-start/<token>`:
the server cancels the run started with that token, or remembers the token for five
minutes so a start that registers later is refused with `409 START_CANCELLED`.

To try this without spending anything, start the stub fixture (two slow fake
members, no CLI is reached: it sets `PATH=/nonexistent` itself) and open
`http://127.0.0.1:4100`; kill it after:

    pnpm exec tsx packages/web/test/fixtures/lifecycle-server.ts
