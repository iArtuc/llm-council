# LLM Council — Architecture & Design

A deep explanation of what this project is, how it works, and *why* it's built
the way it is. For a quickstart see [`README.md`](README.md); for
working-in-the-repo conventions see [`CLAUDE.md`](CLAUDE.md).

---

## 1. The core idea

The LLM Council makes several AI CLIs **deliberate** on a question and then
synthesizes a single answer. It is inspired by
[karpathy/llm-council](https://github.com/karpathy/llm-council), with one
deliberate constraint: **no API keys**. Every member runs as a *headless CLI* —
`claude`, `codex`, and Google's `agy` on the subscriptions you already pay for, plus
free local models via `ollama`. Nothing is billed per token; the council spends your
existing subscriptions and your own compute.

It is best understood as a **judgment engine, not a research engine**. Its value
is *diverse, independent opinions that argue with each other* over material you
give it — a plan, a design, a draft, a decision. The output is one synthesized
verdict that also **preserves where the members disagreed**, rather than flattening
everything into bland consensus.

This shapes everything downstream:

- The strongest use is **`critique` / `review` / `decide`** on something solid you
  already have, not open-ended web research (the members are stateless CLIs given
  exactly the material in the prompt).
- The verdict must be **trustworthy and neutral** — see §3, which is most of why
  the design is shaped the way it is.
- Runs are **worth keeping** (a decision log) and **worth continuing**
  (follow-ups).

---

## 2. The deliberation pipeline

A run flows through up to four stages. The engine is an async generator that
**streams events** as it goes (see §7 for the event list), so the CLI and web UI
render progress live.

```
            ┌─────────┐     ┌────────┐     ┌──────────┐     ┌──────────┐
question ─▶ │ ANSWER  │ ──▶ │  RANK  │ ──▶ │  DEBATE  │ ──▶ │ CHAIRMAN │ ──▶ verdict
            └─────────┘     └────────┘     └──────────┘     └──────────┘
            all members     anonymized      optional         one member
            in parallel     Borda vote       rebut/revise    synthesizes
```

**Quick pass.** With `CouncilOptions.quick` the whole rank block is skipped (so debate and
re-rank are too, and `rounds` is ignored) and the chairman gets exactly one attempt: the
fixed chairman, or the default chairman (`claude`) when voted, if its answer is ok, else the
first ok member in roster order (`selectQuickChairman`); no fallback loop. The chairman prompt
gets the answers in roster order plus a "no peer ranking (quick pass)" note. A failed quick
chair leaves `verdict` null with the answers kept and `error: "quick chairman failed: ..."`.
At most members + 1 calls.

### Stage 1 — Answer
Every member answers the prompt **in parallel**, streaming text chunks. The prompt
is built per *mode* (§4). For judgment modes the artifact (the thing under review)
is embedded here. A member that errors or times out is dropped; the run continues
with the rest (failure isolation, §8).

### Stage 2 — Rank (needs ≥3 members)
Each member is shown the **other** members' answers, *anonymized* and shuffled into
`Response A/B/C…` labels, and asked to rank them best-first and critique each, as a
JSON ballot. Reviewers run **in parallel** (same group gate as the answer stage);
ballots are kept in member order regardless of completion order. Ballots are
aggregated with a **normalized Borda count** into a leaderboard. If the first pass yields
**zero** valid ballots while at least two openings are usable, the run takes the unranked
fallback (Stage 4) instead of debating. This stage is **skipped entirely with fewer than 3 members** — see §3.

### Stage 3 — Debate (optional)
Members see their peers' answers and the critiques of their own, then rebut and
emit a possibly-revised answer. `--rounds N` forces N rounds (capped at 5);
`--rounds auto` adds a single round **only when the council disagreed** (a
first-pick-split heuristic). After debate, the council **re-ranks** the revised
answers so the chairman gets a current ordering. Debate is non-anonymous (peers are
named) so members can address each other directly.

### Stage 4 — Chairman
One member synthesizes the final answer from the (anonymized) ranked answers. The
chair is either **fixed** (default: `claude`) or the **`voted`** leaderboard winner,
with fallback to the next-eligible member if the chosen chair has failed. In
judgment modes the chairman emits a structured verdict (§4); in `ask` mode it's a
single answer.

**Unranked fallback.** With zero valid initial ballots and at least two usable openings (not
quick, not aborted), `runCouncil` emits one `rankings` event with `fallback: "no_valid_ballots"`
and an empty leaderboard, skips debate and re-rank regardless of `--rounds`, and makes exactly
one chair attempt. The chair is chosen by `selectQuickChairman` over every usable opener (rank
failures included); the prompt lists the openings in roster order with `noBallots` wording
and a note that no peer ballots existed. `Transcript.rankingFallback` records it and rank errors
stay in the transcript. A later re-rank with zero ballots does not trigger it: the initial
ranking is kept.

**Grounded findings (diff reviews only).** When the CLI captured a git diff
(`CouncilOptions.artifactKind = "git-diff"`) in `review` or `critique` mode, the chairman
prompt also asks for a trailing ```json `{"findings": [...]}` block. `extractFindings`
splits it from the prose, `validateFindings` checks every entry against
`parseUnifiedDiff(artifact)` (path, line on that side, verbatim evidence; a near miss
within 3 lines is corrected), and the result lands in `Transcript.findings` (kept items
plus dropped ones with a reason). `Transcript.verdict` holds the prose only; the raw reply
is kept as `chairmanRaw`. There is no retry and no extra model call: a reply with no
usable block just yields `findings.parseError`.

---

## 3. Verdict neutrality (the heart of the design)

A council is only as good as how much you can *trust its verdict*. Two structural
biases threaten that, and most of the engine's design exists to counter them.

### The problem
1. **Self-preference.** If a member ranks its own answer (even blinded), LLMs show
   a measurable tendency to prefer their own style — inflating their own score.
2. **The synthesizer is a participant.** The chairman is one of the members. If it
   sees answers tagged with real model names and a "this one won" ranking, it
   anchors on the apparent winner, defers to recognizable models, and favors its
   own answer. The careful anonymization done during ranking would be thrown away
   at the exact step where bias matters most.

### The countermeasures
- **Self-exclusion.** Each reviewer ranks only its *peers'* answers — never its own
  (`council.ts` builds an `others` view per reviewer). A model literally cannot
  vote for itself.
- **Normalized Borda.** Scores are the *mean* points per ballot that ranked a
  candidate, not the raw total. This keeps a candidate that happens to appear in
  more ballots (e.g. when another reviewer's ranking fails) from being
  mechanically favored. With every reviewer balloting, the divisor is uniform and
  ordering is unchanged — the normalization only corrects the asymmetric case.
- **Anonymized chairman.** The synthesizer is fed an `AnonCouncilView`: answers as
  `Response A/B/C…` (rank order kept, model names stripped), peer critiques keyed by
  those same labels with reviewer identity dropped, and a disagreement note
  *genericized* so it carries no member id (e.g. "a majority favored one answer"
  instead of "majority #1: claude"). The framing tells the chair to *weigh the
  arguments, not the source*, and not to echo the labels back. **No member id
  reaches the chairman prompt.**
- **Skip ranking under 3 members.** With only two members, a self-excluded ballot
  ranks a single answer — zero Borda points, a fake tie resolved by id-sort that
  *looks* deliberative but isn't. So with fewer than three OK members the rank stage
  is skipped: no leaderboard, both answers go to the chairman unranked. (The council
  still *runs* with two members — the quorum to answer + synthesize is 2; only
  ranking needs 3.)

### Honest limitations
Neutrality is **best-effort, not guaranteed**:
- Keeping rank order means the chairman still knows *which answer won* (a deliberate
  trade-off to preserve the consensus signal).
- A model can self-identify inside its own prose ("As a model built by…"), and the
  debate stage is non-anonymous, so identity can leak through *content* the
  anonymization layer doesn't control. A test asserts the *rendered* chairman prompt
  contains no member id/name — that covers the structural leaks we own.
- The transcript always records the **real** ids, answers, and attributions — only
  the *prompt* is anonymized. Nothing is lost for the log or for debugging.

---

## 4. Modes, artifacts, and dissent-preserving output

A run has a **mode** that picks the prompt set and the chairman's job:

| Mode | What members do | Chairman output | Needs an artifact? |
|------|-----------------|-----------------|--------------------|
| `ask` (default) | answer the question | one synthesized answer | no |
| `critique` | adversarially red-team the artifact | consolidated critique | yes |
| `review` | strengths + weaknesses + improvements | balanced review | yes |
| `decide` | take a clear position (or an explicit hold) | Verdict (`Recommend:`/`Hold:`) / Deciding constraint / Evidence that would change it / Points of contention / Dissent | question or artifact |

- **Artifact** = the material under review, from repeatable `--file <path>` (captured in
  `packages/cli/src/file-capture.ts`: workspace-contained, framed per file, recorded as a
  `files` `artifactSource` manifest; `follow` reuses the saved snapshot and discloses
  clipping), piped stdin, or a git diff (`--diff`/`--staged`/`--base`; captured in
  `packages/cli/src/git-diff.ts`, recorded as `artifactSource` on the run), capped at `MAX_ARTIFACT_CHARS` (24k). It is threaded in full into the
  **answer** and **chairman** prompts. In `critique`/`review` the **rank** prompt also
  gets it, clipped to `RANK_ARTIFACT_CLIP_CHARS` (8k), with an instruction to rank down
  claims the artifact doesn't support — otherwise reviewers judge findings about code
  they can't see and can't catch hallucinated ones. With `--context-file` the artifact is the
  Git diff, then `=== SUPPLEMENTAL CONTEXT FILES (working tree, reference only) ===`, then the
  `--file`-style frames, under the one 24k cap. The record keeps `artifactSource.contextFiles` and
  `patchRange` (taken at assembly, never found by searching the text); the CLI also passes the patch
  to the engine as `CouncilOptions.findingsPatch`, which findings validate against (every git-diff run
  passes it, so a verbatim untracked name in the header can never ground a finding), and sets
  `CouncilOptions.contextFiles`, which adds the instruction line to opening, solo and chair prompts and a clip note to review/critique rank
  prompts (without it every prompt is unchanged). Coverage goes through `coverageOf(record)` (PR, saved `.md` and MCP) and recheck/follow through `patchOf(record)`, all over `patchSliceOf(record)`: the stored range if valid, else an unambiguous legacy boundary rebuilt from the saved source (one distinct offset), else unknown. `ask`/`decide` rank prompts and
  debate prompts never carry it (prompt size). Embedded answers are clipped at
  `ANSWER_CLIP_CHARS` (6k).
- **Effort** (`low|medium|high|xhigh|max`) is a normalized lever applied at roster
  construction: `claude → --effort`, `codex → -c model_reasoning_effort=`,
  `gemini → agy --effort`; local models ignore it. Defaults per mode: `critique`/`decide` = high,
  `review`/`ask` = medium. It is **not** part of `CouncilOptions` — it's baked into
  the adapters when the roster is built.
- **Dissent-preserving verdict.** In the three judgment modes the chairman emits a
  structured markdown verdict:

  ```
  ## Verdict              <- the synthesized recommendation
  ## Points of contention <- where members genuinely diverged (or "largely in agreement")
  ## Dissent              <- the single strongest minority view worth preserving (or "None.")
  ```

  The engine parses this **once** (`dissent.ts:parseVerdictSections`) and emits it as
  `chairman_verdict.sections`; the CLI and web render from that structure, never
  re-parsing. `ask` mode stays a single unstructured answer. The contention/dissent
  text is grounded in the (anonymized) peer critiques the chairman was shown.

---

## 5. Members, adapters, and the registry

A **member** is one CLI wrapped as a `CouncilMember` adapter — an object with an
`ask(prompt, signal)` method that spawns the CLI headless and yields stdout chunks.
Adapters are **stateless**: every `ask()` is a fresh process. There is no CLI
session memory; *all* context (debate history, prior answers) is carried in the
prompt text.

### Headless invocations (pinned in the adapters)
- `claude -p --output-format json [--effort <level>] --no-session-persistence` —
  the answer is the envelope's `result` (or `structured_output`); `usage`/`total_cost_usd`
  feed usage reporting. Print mode emits only at the end in text mode too, so no streaming
  is lost.
- `codex exec --skip-git-repo-check --json --ephemeral - [-c model_reasoning_effort=<level>]`
  — JSONL events; the answer is the last `agent_message` item (what plain mode prints),
  tokens come from `turn.completed`. Stdout with no JSON events passes through as text.

Member hygiene (`MemberHygiene`, read from the env by `registry.ts` at roster build):
claude/codex calls are not saved as resumable sessions (`--no-session-persistence` /
`--ephemeral`) unless `COUNCIL_KEEP_SESSIONS=1`. Neutral mode (the default; `COUNCIL_NEUTRAL=0` turns it off) strips the
user's personal setup so the voices are independent of it: claude gets `--safe-mode
--strict-mcp-config` (no CLAUDE.md, plugins, hooks, skills, MCP), codex gets
`--ignore-user-config`. Deliberately **not** `--tools ""` (structured output may rely on
an internal tool) and not `--bare` (it disables subscription OAuth). Made the default after a live run on 2026-12-20 (works; claude input tokens ~2.5× lower,
cost ~5×). Side effect: codex uses its default model, not the user's `config.toml`.
- `agy -p <prompt> [--effort <level>]` — Google's **Antigravity CLI**, backing the `gemini` member
  (the old Gemini CLI is sunset 2026-06-18). Verified to emit clean stdout under a
  piped/subprocess non-TTY, so no PTY shim or trust flag is needed.
- Ollama's HTTP API (`POST /api/generate` at `OLLAMA_HOST`) — three local members: `local-qwen`
  (`qwen3.5:27b`, overridable via `COUNCIL_LOCAL_MODEL`), `local-deepseek`
  (`deepseek-r1:32b`), `local-gemma` (`gemma4:26b`). Not `ollama run`: Ollama 0.40 prints the
  model's reasoning on stdout before the answer, so it became the answer and broke every local
  JSON reply. The API returns reasoning in a separate `thinking` field, which is never read.
  Ordinary models get `think: false` (qwen3.5 otherwise thinks for minutes on a one-line diff);
  `local-deepseek` gets `think: true`, because it ignores `false` and inlines `<think>`.

claude and codex read the prompt on stdin (no per-argument size limit, not
visible in `ps`); `agy` takes it as argv, because its only stdin mode is an undocumented
stream-json format. `adapters/sanitize.ts` runs CLI stdout through a line-renderer that
applies cursor moves and strips ANSI, and `ranking.ts` strips control chars before
`JSON.parse` as a second layer.

**Local models share a concurrency group.** Each Ollama member carries
`concurrencyGroup: "ollama"`; within a stage `runStageConcurrently` runs members of
one group **one at a time** (members in other groups, or with none, stay parallel),
so two large local models never load into memory at once.

**Reasoning models.** `local-deepseek` sets `reasoning: true` — it emits
`<think>…</think>` chains. `think.ts:stripThink` removes them: the engine strips
reasoning members' *stored answers* (so think text never reaches chairman/debate
prompts), and `ranking.ts` strips *unconditionally* in `extractJson` (a safe no-op
otherwise) so stray braces inside a think block can't break the ranking JSON.

### The registry — one source of truth
`registry.ts` holds `MEMBER_REGISTRY`, mapping each id to
`{ id, name, supportsEffort, makeAdapter(effort) }`. From it derive `ALL_MEMBERS`,
`buildRoster(ids, effort)`, the CLI's `--members` validation, and the web UI's
member checkboxes (via `GET /members` → `memberCatalog()`). `doctor` keeps a
separate `CHECK` map (member id → probe command) since the probe binary differs
from the id (`gemini → agy`, every `local-* → ollama`).

**Adding a model (e.g. Grok)** is one adapter file in `adapters/` plus one entry in
`MEMBER_REGISTRY` (and a matching `doctor` `CHECK` entry) — it then appears in the
CLI, `doctor`, and the web checkbox list automatically.

---

## 6. Decision log & follow-up

### Outcome and single-member answers
`runCouncil` always sets `transcript.outcome` (`council_verdict | single_member_answer |
solo_review | no_verdict | failed | cancelled`). `CouncilOptions.singleAnswer: "return"` (set only by the CLI
and MCP) ends the run after the answer stage when fewer than two answers are usable
(non-blank after cleaning): one usable answer becomes `singleMemberAnswer` with no verdict,
zero ends `failed`. Web, TUI and eval don't set it. `outcome.ts` holds the pure helpers
(`stageFailures`, `runOutcome` for legacy records, `skippedLine`, `failureLine`); preflight
`skippedMembers` are passed into `buildRunRecord`, and the `.md` lists both under
`## Run warnings`.

The CLI-only `CouncilOptions.soloReview` (git-diff `review`/`critique`, exactly one dispatchable
member) takes a solo path: one answer-stage call with `soloDiffPrompt`, then `extractFindings` and
`validateFindings` against the patch; no rank, debate, chairman or retry. The result is
`outcome: "solo_review"` with `soloReview: {memberId, text}` and the usual `findings`, always labelled
as one reviewer's review. A blank-prose (findings-only) reply is `failed`. `review --recheck` accepts
a solo review as its parent.

### Persistence
Every CLI run is saved (unless `--no-save`) to
`${COUNCIL_HOME:-~/.council}/runs/<runId>.{json,md}`:
- `<runId>.json` — the full, canonical `RunRecord` (mode, effort, participating
  members, question, the original artifact, and the complete transcript).
- `quick` (on the transcript) and `deadlineSec` (on the record) mark a quick pass and its
  wall-clock budget; the `.md` and `council log` show them.
- `workspace` (on the record, CLI runs only) scopes `council follow`.
- Quick answer cutoff: `CouncilOptions.answerCutoffMs` starts a stage-local abort at the
  answer stage start; members still running fail as `timeout` with `timeoutReason "cutoff"`
  (a member still queued for a spawn slot ends `cancelled`, never spawned), and
  `Transcript.cutoffMembers` names both. The CLI and MCP set it for quick runs only.
- Findings coverage lines (`Files reviewed` / `Files in diff (findings unavailable)` /
  `Not reviewed`) are built once in `run-record.ts` from `coverageOf` (`coverageFromPatch` over the patch slice)
  for the PR text, the `.md` and MCP. Capture derives file stats and binary omissions from the patch itself;
  `--numstat` survives only as the best-effort oversize diagnostic on overflow.
- `<runId>.md` — a skimmable summary (question, verdict, contention, dissent,
  leaderboard).

`council log` lists recent runs newest-first; `council log <runId>` prints one run's
markdown. The web server saves only when `COUNCIL_WEB_SAVE` is set (it may be a
shared host).

Design points that matter:
- **The engine stays pure.** All filesystem I/O lives in `adapters/store.ts`; the
  engine core never writes. The *caller* (CLI/web) generates the `runId` and passes
  it in via `CouncilOptions.runId` (the engine's internal counter is per-process and
  not unique across invocations).
- **Safety.** runIds are validated against `^[A-Za-z0-9._-]+$` and the resolved path
  is asserted to stay inside the runs directory (no traversal); writes use the `wx`
  flag (never silently overwrite) with `0600` files and `0700` dirs. `listRuns`
  tolerates corrupt/mismatched files and bad timestamps without aborting.

### Finding recheck
`council review --recheck <run-id> --finding <n|1,3|all>` (`cli/src/recheck.ts`, pure parts in
`engine/src/recheck.ts`) re-judges saved findings in one `runMember` call (no retry, no fallback, 120 s
deadline). Order: workspace policy and strict workspace resolution first, then the parent (must be a
`review`/`critique` run of this exact workspace with a git-diff source and validated findings), then
the member, then `captureRecheck` in `git-diff.ts`: one read-only `git diff <parent baseSha>` over the
literal selected paths (plus recorded rename sources) with the strict git env, so committed, staged and
unstaged fixes count and a moved base ref changes nothing. Each path gets a state (`ok`, `reverted`,
`removed`, `binary`, `untracked`, `non-regular`, `empty`); anything but `ok` is settled as `cant_tell` with no
evidence sent, except a finding whose own edit was undone: its restored original lines are sent (`recheck.ts:undoneRegion`). The evidence (original hunks and current patches, each once, numbered lines) is capped at
24,000 chars. The reply is schema-constrained but still validated: a malformed envelope or a duplicate or
unexpected id fails the run (exit 1); a bad row, or a definite status whose cited line is not a new-side or
context line of that path's current patch, becomes `cant_tell`. The result is saved as a normal `RunRecord`
with `kind: "recheck"`, `parentRunId` and a `recheck` payload and a minimal transcript, so `log` and the
store need no new reader; implicit `follow` skips it. Finding numbers (`#n`) are the 1-based index into the
saved `findings.items`.

The operation lives in `cli/src/recheck-op.ts` (`prepareRecheck`: parent checks, member, async abortable `captureRecheckAsync`, evidence;
`executeRecheck`: readiness, the one call, reply validation) and returns typed results with no output of its own. The CLI maps them
to exit codes; the worktree-bound MCP tool `recheck_diff` maps them to error codes, so both surfaces give the same rows.

### Follow-up
`council follow "question" [--run <id>] [--mode m]` continues a prior run. It loads
the parent (explicit `--run <id>`, else the latest), composes its **verdict +
contention + dissent + original artifact** into a context document
(`composeFollowupArtifact`, clipped to the artifact cap with the original artifact
trimmed first), and runs a *fresh* council in the parent's mode (overridable with
`--mode`). The follow-up is saved as a new run linked by `parentRunId`, so chains are
visible in the log. An explicit `--run` that doesn't exist fails loudly — it never
silently falls back to "latest". Without `--run` the parent is the newest run whose
`RunRecord.workspace` (git top-level or real cwd, set by the CLI only) equals the current
workspace; records without one are never picked implicitly. The follow prints the parent
before probing and reuses its `members` unless `--members` was typed or an explicit
`--profile` sets them. `followCommand` lives in `cli/src/run.ts`.

### Profiles
`council profile save|load|list|delete|show` lets a user persist a named run
configuration (mode, members, effort, chairman, rounds) as JSON under
`${COUNCIL_HOME:-~/.council}/profiles/<name>.json` and replay it, instead of
retyping flags. It is a **CLI-only** feature — the engine orchestration, TUI, and
web are untouched.

Two design points keep it consistent with the rest of the system:
- **It reuses the fs boundary.** A pure `Profile` type + name validation +
  parse-guard live in `engine/src/profile.ts`; all reads/writes live in
  `engine/src/adapters/profile-store.ts` — the *second* (and only other) filesystem
  site after `store.ts`, reusing the same `resolveCouncilHome()` and the path-
  containment + `0600`/`0700` pattern. The engine core stays pure.
- **CLI flags override a loaded profile, for free.** `parseArgs` stays synchronous
  and fs-free (it only records the profile action/name/rest); `main()` does the
  async load, then runs `parseArgs([...profileToArgv(profile), ...cliRest])`. Because
  each flag is last-wins, anything the user passes after `profile load` overrides the
  saved value — a profile is a starting point, not a lock. A missing profile field
  emits no argv, so the normal engine/CLI default applies.

---

## 7. Architecture & package boundaries

A pnpm monorepo, three packages with a strict dependency direction
(`cli`/`web` → `engine`, never the reverse):

```
packages/engine/   # the brain: a pure, I/O-free orchestrator that emits events
packages/cli/      # `council` terminal command (args.ts parser + index.ts dispatch)
packages/web/      # Fastify app factory (app.ts) + SSE + vanilla-JS frontend
```

### The engine is I/O-free
`runCouncil()` is an async generator that takes `CouncilMember` adapters as an
**injected dependency** and emits `CouncilEvent`s. It must never `spawn` a process
or touch the filesystem itself. Only `adapters/spawn.ts` (+ `doctor.ts`) touch
`node:child_process`, and only `adapters/store.ts` and `adapters/profile-store.ts`
touch the filesystem (plus `adapters/schema-file.ts`, which writes codex's temp
schema files). Outside the engine, the CLI's `packages/cli/src/git-diff.ts` runs `git`
(no shell) to capture `--diff` input before a run starts. This is what makes the whole stage machine **unit-testable
against a deterministic mock adapter**, with no real CLI calls.

Every verdict records `Transcript.chairInputMemberIds`: the members whose non-blank answers
appeared in the chair prompt, in prompt order. `renderPrMarkdown` uses it for `Contributors`
(legacy records fall back to the saved roster intersected with non-blank answers) and adds a
`### Warnings` section. With the unranked fallback the call ceiling is N + 2R + 1; the review
eval marks a recovered full arm `verdict (unranked)`.

### The event stream
`runCouncil` yields a typed `CouncilEvent` union the consumers render:

| Event | Meaning |
|-------|---------|
| `run_start` | run id + question |
| `stage_start` | entering answer / rank / debate (with round) / chairman |
| `member_chunk` | streamed text from a member |
| `member_answer` | a member's complete answer for a stage |
| `member_error` | a member failed (kind: timeout / exit / empty / parse / invalid / cancelled) |
| `rankings` | the leaderboard + ballots |
| `debate_round` | revised answers after a debate round |
| `chairman_verdict` | the verdict + parsed `sections` (decide adds `disposition`, `decidingConstraint`, `evidenceThatWouldChangeIt`; persisted as `Transcript.verdictSections`, legacy records not migrated) |
| `done` | the final `Transcript` |

A `rankings` event may carry `fallback: "no_valid_ballots"` (the unranked fallback, §2 Stage 4).

The CLI consumes these and prints; the web server publishes them over SSE
(`GET /events/:runId`) with Last-Event-ID resume, and the browser renders panels +
leaderboard + verdict live. Persistence happens at the `done` event, in the caller.

---

## 8. Robustness

- **Failure isolation.** A member that errors/times out is dropped and recorded;
  the run continues with the rest. The verdict is produced as long as the quorum
  (2 OK members) is met; below it, the council still synthesizes over whatever
  answered, and if *nothing* usable remains the transcript carries an `error`.
- **Timeouts & cancellation.** Each member call is bounded by three windows in `member-run.ts`: a **no-output
  grace** (`MEMBER_FIRST_OUTPUT_GRACE_MS`, 5 min) before the first chunk (an adapter
  may yield `""` as a heartbeat — codex does per JSONL chunk — which restarts this
  window without counting as output), an
  **idle timeout** (`MEMBER_IDLE_TIMEOUT_MS`, 90 s) reset on every chunk once
  streaming begins, and a **hard ceiling** — the user-facing timeout knob
  (`CouncilOptions.timeoutMs`). The CLI uses `DEFAULTS.timeoutMs` (20 min); the web
  exposes an adjustable ceiling validated into `MIN/MAX_TIMEOUT_MS` (10 s – 60 min).
  All three windows start when the CLI process spawns, not when the call is queued:
  time waiting for one of the `MAX_CONCURRENT_SPAWNS` slots is not held against a member.
  The earliest window to fire aborts the call; a streaming member is protected by
  the idle window up to the ceiling, while a silent/buffering member is bounded by
  the grace then the ceiling. The timeout is **per member, per attempt** — total
  run wall-clock is not separately capped. An `AbortSignal` is threaded from the caller through to
  `spawnStream`, so the web "Cancel" button actually kills the child processes;
  a cancelled run is not persisted.
- **Structured ballots.** The first rank attempt passes a per-ballot JSON Schema
  (`ranking.ts:rankingSchema` — `ranking` limited to that reviewer's labels, one
  required critique per label, `additionalProperties: false`) through
  `CouncilMember.ask(…, { jsonSchema })`. Adapters map it to the CLI's own flag:
  `claude --output-format json --json-schema <inline>` (the ballot is read from the
  envelope's `structured_output`), `codex exec --output-schema <file>` (a content-addressed
  0600 file in a private per-call temp dir, removed when the call ends — `adapters/schema-file.ts`),
  `agy --output-format json --json-schema <inline>` (agy refuses the schema without json output; the answer is read from the envelope's `structured_output`), and Ollama's `format` field (the full schema, enforced).
  Answer, debate and chairman calls never get a schema, so their argv is unchanged.
- **Ranking JSON tolerance (fallback).** Ballots are still extracted from fenced/embedded
  JSON and control-char-stripped before parsing. A parse/invalid failure is retried once
  with the repair prompt (its own bad output + the exact error); an exit/empty failure on
  the structured attempt is retried once with the plain rank prompt. Retries never pass a
  schema, so a CLI whose structured mode misbehaves degrades to the old path.
- **Concurrency caps.** `MAX_CONCURRENT_SPAWNS` (8) bounds simultaneous child
  processes via a semaphore; `MAX_ACTIVE_RUNS` (4) bounds concurrent web runs. A web run with no SSE
  subscriber for 5 min (`ORPHAN_ABORT_MS` in `web/src/runs.ts`) is aborted, so a closed tab
  stops spending quota; finished runs stay replayable.
  Separately, members sharing a `concurrencyGroup` (the local Ollama models) are
  serialized within a stage so two large local models never co-load (see §5).
- **Size caps.** `MAX_QUESTION_CHARS` (8k), `MAX_ARTIFACT_CHARS` (24k),
  `ANSWER_CLIP_CHARS` (6k), `CRITIQUE_CLIP_CHARS` (300) /
  `MAX_CRITIQUE_DIGEST_CHARS` (3k) for the dissent digest, `WEB_BODY_LIMIT` (512 KB).

---

## 9. Configuration reference

### Environment variables
| Var | Effect | Default |
|-----|--------|---------|
| `COUNCIL_HOME` | where runs are saved | `~/.council` |
| `COUNCIL_LOCAL_MODEL` | the `local-qwen` member's ollama model | `qwen3.5:27b` |
| `COUNCIL_WEB_SAVE` | persist web runs when set | off |
| `COUNCIL_NEUTRAL` | `0` = load personal setup; otherwise claude `--safe-mode --strict-mcp-config`, codex `--ignore-user-config` | on |
| `COUNCIL_KEEP_SESSIONS` | `1` = keep claude/codex calls as resumable sessions | off |
| `PORT` | web server port | 4000 |

CLI flags `--quick` (single pass) and `--deadline <s>` (integer 10..3600; defaults to 120
with `--quick`) are CLI-only. The deadline is a timer in `cli/src/run.ts` on the run's
AbortController, started before the preflight; the CLI rewrites the engine's cancelled error
to `deadline reached after <s>s` and saves the run. Exit codes: 0 verdict, 3 no verdict but
answers, 1 none, 130/143/129 for signals.

### Key constants (`engine/src/config.ts`)
`MAX_ROUNDS=5`, `QUORUM=2` (rank needs ≥3), `MAX_CONCURRENT_SPAWNS=8`,
`MAX_ACTIVE_RUNS=4`, `MAX_QUESTION_CHARS=8000`, `MAX_ARTIFACT_CHARS=24000`,
`ANSWER_CLIP_CHARS=6000`, `RANK_ARTIFACT_CLIP_CHARS=8000`, `MIN_TIMEOUT_MS=10000`, `MAX_TIMEOUT_MS=600000`,
default `timeoutMs=300000`, `CRITIQUE_CLIP_CHARS=300`,
`MAX_CRITIQUE_DIGEST_CHARS=3000`, `WEB_BODY_LIMIT=524288`.

---

## 10. Testing strategy

- **Deterministic & offline.** `pnpm test` runs Vitest against a **mock adapter**;
  no real CLI is ever called. Inject a deterministic `shuffle` to make
  anonymization reproducible.
- **Golden prompts.** `goldens.test.ts` locks the `ask`-mode base prompts with
  inline snapshots, so an accidental prompt change is caught. Deliberate changes are
  regenerated with `vitest -u` and the diff reviewed.
- **Pure units.** The serialization (`run-record.ts`), follow-up composer
  (`follow-up.ts`), anonymization (`anonymize.ts`), ranking (`ranking.ts`), and store
  (`adapters/store.ts`, against a temp `COUNCIL_HOME`) are all unit-tested in
  isolation.
- **Real CLIs cost money.** Keep live tests small — one-sentence questions, tiny
  artifacts, `--rounds 0`, a reduced `--members` set. The local (ollama) members are
  free; prefer them when validating mechanics.

---

## 11. Member observability (lifecycle events)

`runCouncil` emits a uniform per-member contract for every stage: one
`member_start` when a member begins running, then exactly one terminal —
`member_answer` (rank's carries the raw ballot JSON), `chairman_verdict`, or
`member_error`. `stage_start` carries the participating `members` for
answer/rank/debate (chairman is dynamic, so it has no queued state). A member
cancelled while still queued emits `member_error{cancelled}` with no
`member_start` and no spawn. Consumers derive queued/running/done/failed purely
from a member's own events — no sequential inference. The CLI prints status
lines plus a 15 s heartbeat for members running past 20 s; the web shows
per-panel badges with a client-side elapsed timer (elapsed is client-observed,
not engine-accurate).

---

## 12. Usage reporting

Every finished transcript carries `usage` (one `UsageEntry` per member per stage:
`elapsedMs`, `ok`, and `inputTokens`/`outputTokens`/`costUsd` when the CLI reported them —
rank's retry is folded into the same entry, with `calls: 2` so call counts stay honest) and `stageTimings` (wall-clock per stage, in
run order, debate rounds numbered). Adapters report tokens through
`AskOptions.onUsage`; today claude (tokens incl. cache + API-equivalent cost, notional on
a subscription), codex (tokens) and ollama (prompt and output tokens) do; agy reports tokens only on schema calls (its json envelope) and elapsed time otherwise.
`usage-summary.ts:summarizeUsage` renders it for the CLI (after the verdict), the TUI log
and the saved run's markdown (`## Usage`); the web renders the same aggregation as a
table from the SSE `done` transcript (`web/public/usage.js`, unit-tested). Both fields are
optional on `Transcript` so runs saved before this still load.

---

## 13. Evals

`engine/src/eval.ts` is pure: `runEval` takes the question list, injected members and an
optional judge member, runs `runCouncil` per question, and returns results plus a
summary (`renderEvalMarkdown` formats it). The **single-model baseline** is each
member's `member_answer` from the answer stage (think-stripped), captured before
debate overwrites `transcript.answers` — same prompt as asking that model alone, zero
extra calls. The **judge** gets the verdict and the singles as `Candidate A/B/…` in a
shuffled order (no member ids), with the question's reference/rubric, and must return
`{"scores": {label: 1–10}}` (`jsonSchema` passed, `extractJson` tolerant parse); a
failed or invalid judge reply is recorded as `judgeError`, never fatal. **Agreement** is
`max(firstPlaceVotes) / sum(firstPlaceVotes)` from the leaderboard (null when ranking
was skipped). Cost per member alone = that member's answer-stage `UsageEntry`s; council
cost = every entry. The CLI (`council eval`) loads the JSON file, refuses a real run
without `--yes` (prints a call estimate), uses `dryRunMember` (adapters/mock.ts — a
canned member that speaks every protocol) for `--dry-run`, and saves via
`store.ts:saveEval` to `COUNCIL_HOME/evals/<evalId>/` (`wx`, `0600`/`0700`).

`council eval --suite review` is `engine/src/review-eval.ts` (pure, beside `runEval`):
`parseReviewSuite` validates `evals/review/manifest.json` (the CLI supplies the patch text),
`runReviewEval` runs each fixture through the selected arms one at a time (default quick, full and solo;
canonical order, the first arm rotating by the fixture's position, the plan recorded on the result) and `renderReviewEvalMarkdown` formats it. Council arms are `runCouncil`
in `review` mode with `artifactKind: "git-diff"`; solo is `runCouncil` with `soloReview: true` and one member
(the production one-reviewer path; a findings-only reply is `failed`, a success is `solo_review`). Calls are counted by wrapping each member's `ask` (at `onSpawn` for
`reportsSpawn` members, so a call cancelled in the spawn queue is not counted); wall time is a
monotonic clock from arm start to outcome. `scoreFindings` is deterministic: path, side, line
tolerance within one hunk and an accepted phrase, then a maximum one-to-one assignment; a second pass
reports same-location phrase misses as a diagnostic that never changes a score.

---

## 14. MCP server

`cli/src/mcp.ts` builds an `McpServer` (`@modelcontextprotocol/server` 2.x, zod 4 input
schema) with two tools, `ask_council` and `preview_council` (doctor probes only, no roster, no save), and `council mcp` serves it with `serveStdio`. The
handler validates mode/artifact/members/chairman the same way `POST /run` does, runs the
doctor, then drives `runCouncil` with the request's `ctx.mcpReq.signal` (client cancel ⇒
members killed) and maps `stage_start` / `member_answer` / `member_error` to
`notifications/progress` when the request carried a `progressToken`. The result is the
verdict + `summarizeUsage` text and a `structuredContent` object; a run with no verdict
is an `isError` result, not a protocol error. Its outside world (`roster`, `doctor`,
`save`) is injected as `McpDeps`, so tests drive it through the SDK's
`InMemoryTransport` with `dryRunMember`s; one test spawns the real `council mcp` over
stdio with `PATH=/nonexistent` to prove the wiring and stdout hygiene without any
member CLI. `ask_council` takes `quick?: boolean`: the engine quick option, effort `low`, and
a 120 s deadline combined with the request signal via `AbortSignal.any`; a quick run with
answers but no verdict is an `isError` result listing the answers, with no `structuredContent`.
`ask_council` also takes `noSave` (skips `deps.save`), accepts one member and sets
`singleAnswer: "return"`; its structured content carries `outcome`, `skippedMembers` and
`stageFailures`.
`council mcp --worktree <dir>` binds a worktree (`bindWorktree`, re-checked per call by `revalidate`) and
registers `review_diff`: strict input, shared run slots with `ask_council`, the bound root's policy via
`applyWorkspacePolicy`/`preflight` (shared with the CLI run path), strict `captureDiff`, `runCouncil` with
`artifactKind: "git-diff"` (solo for one usable member), a saved `RunRecord`, and a structured result with
stable error `code`s. Member CLIs start in the root through `buildRoster(ids, effort, cwd)` into `spawnStream`.
`ask_council` never saves after a client cancellation (the request signal is checked before the save); a deadline-only quick run still saves.
`review_diff`'s per-call revalidation and policy lookup run async, timed (5 s), `SIGKILL`ed git probes capped by the request signal and quick deadline; abort/deadline are classified before probe errors, the policy lookup fails closed, and launch binding stays sync with a 10 s timeout.
The SDK is only loaded for the `mcp` subcommand (dynamic import).

## 15. Workspace policy

A per-workspace privacy rule lives in `packages/engine/src/adapters/policy-store.ts` (the
policy's only fs-I/O site; the account home is passed in, never read from `HOME`). The pure
`policy.ts:applyPolicy` filters members and the chair. `cli/src/run.ts:runCommandInner`
enforces it right after the member-id check, before artifact capture or any probe; `follow`
and `profile load` flow through it. Local-only runs skip the CLI doctor and use
`adapters/ollama-http.ts` (loopback `node:http`, no redirects, no proxy env): `/api/status`
must report cloud disabled, `/api/show` must show no remote model (the whole check bounded by
`OLLAMA_VERIFY_TIMEOUT_MS`), then every stage streams from `/api/generate`; a stream without a
`done: true` record fails the call, and thinking-only records are empty heartbeats for
`member-run.ts`. Policy diff capture runs git with the same stripped env and checks its top-level. Workspace identity is `git-diff.ts:strictWorkspaceOf` (GIT_* stripped,
fails closed). MCP, web, eval and the TUI cannot prove a workspace and refuse.

---

## 16. Design history

This system was built in cycles:

1. **Core council** — engine + CLI + web SSE.
2. **Artifact input + modes** — `ask`/`critique`/`review`/`decide`, `--file`/stdin,
   the normalized effort lever.
3. **Dissent-preserving output** — the Verdict / Points of contention / Dissent
   structure.
4. **Verdict neutrality, decision log, follow-up, and model selection** — §3, §6,
   and the member registry (§5).
5. **Multi-model roster** — Gemini moved onto the `agy` (Antigravity) CLI ahead of
   the Gemini CLI sunset, three selectable local Ollama models, the shared
   `concurrencyGroup` so big local models don't co-load, and `<think>`-stripping for
   reasoning models (§5).
6. **Interactive TUI** — an Ink/React shell (`cli/src/interactive/`) wrapping the same
   orchestration, with a pure injected `session.ts`; later restyled, made livelier
   (per-member liveliness), and given markdown rendering.
7. **Web UI redesign** — a card-based layout with live SSE streaming of answers and
   the chairman verdict, an XSS-safe markdown renderer, and a visual/contrast polish
   pass.
8. **CLI profiles** — saved named run configurations under `~/.council/profiles/`
   (§6), CLI-only and additive.
