# CLAUDE.md

Guidance for Claude Code working in this repo. See `README.md` for user-facing
docs and `ARCHITECTURE.md` for the full design explanation (pipeline, neutrality
rationale, event model, persistence).

## What this is

An "LLM council": orchestrates the `claude` and `codex` CLIs, the Google
**Antigravity CLI** (`agy`, backing the `gemini` member — the old Gemini CLI is
sunset 2026-06-18), plus one or more local `ollama` models (all **headless, no API
keys** — subscriptions / local compute) to deliberate on a question and synthesize
one answer. Stages: **answer → anonymized Borda ranking → optional debate →
chairman synthesis.**

## Layout (pnpm monorepo)

```
packages/engine/   # pure orchestrator; the brain. No process spawning in core.
  src/council.ts     # runCouncil() async generator — the stage machine
  src/modes.ts       # MODES registry: ask/critique/review/decide prompt builders
  src/prompts.ts     # base prompt builders (ask mode delegates here)
  src/ranking.ts     # parse/validate ranking JSON + Borda aggregate (normalized per ballots; strips <think>)
  src/anonymize.ts   # per-reviewer label shuffle + buildAnonCouncilView (chairman's anon view)
  src/registry.ts    # MEMBER_REGISTRY — the single source of truth for the roster
  src/think.ts       # stripThink(): drop <think>…</think> from reasoning-model output
  src/chairman.ts    # chairman selection + fallback
  src/disagreement.ts# auto-debate heuristic
  src/member-run.ts  # drive one adapter call: stream, timeout, abort classify
  src/artifact.ts    # resolveArtifact (file>stdin) + size validation (pure)
  src/findings.ts    # parseUnifiedDiff, validateFindings, extractFindings (grounded diff-review findings; pure)
  src/run-record.ts  # RunRecord + buildRunRecord/renderRunMarkdown (pure serialization)
  src/follow-up.ts   # composeFollowupArtifact + followupSnapshot (pure)
  src/profile.ts     # Profile type + name validation + parse guard (pure)
  src/config.ts      # all the caps/constants
  src/eval.ts        # runEval (council vs single members, blind judge) + report (pure)
  src/recheck.ts     # finding recheck: selectFindings, evidence builder + cap, prompt, schema, reply validation (pure)
  src/review-eval.ts # parseReviewSuite, scoreFindings, runReviewEval (`council eval --suite review`; pure)
  src/adapters/      # one file per CLI; spawn.ts spawns; store.ts, profile-store.ts, schema-file.ts are the only fs I/O
packages/cli/      # `council` command (src/index.ts, args.ts, help.ts; src/run.ts is the run/log path with injectable `RunDeps`, returns exit codes; git-diff.ts captures `--diff` input; file-capture.ts is the `--file` capture, fs only); `log`/`follow`/`profile`/`eval`/`mcp` subcommands; profile-args.ts is the profile↔argv glue
  src/interactive/  # TUI shell (Ink React): session.ts (pure, injected), app.tsx (React entry)
packages/web/      # Fastify app factory (src/app.ts) + entry (src/server.ts) + public/ frontend
evals/questions.json # bundled eval question set (`council eval`)
evals/review/        # manifest.json + r01..r12 (default) and h01..h12 (real bugs, only via --fixture) for `council eval --suite review`
integrations/claude-code/council/SKILL.md  # `/council` skill (not installed; docs/claude-code.md says how)
docs/                # guides: cli.md, setup.md, claude-code.md, evals.md (reference detail goes here, README stays short); assets/ has the README images
```

## Commands

- `pnpm test` — Vitest unit tests. **Deterministic, mock adapter, no real CLI calls.**
- `pnpm -r exec tsc --noEmit` — typecheck all packages.
- `pnpm council ...` — run the CLI (spends subscription / local compute). The root script `cd`s to
  `$INIT_CWD`, so it runs in the invoking directory (also under `pnpm --dir`); the CLI itself uses `process.cwd()`.
- `pnpm web` — run the web server on :4000 (kill the PID after; never leave :4000 bound).
- `pnpm council doctor` — `--version` check of each member's CLI plus local Ollama readiness (daemon + installed tag); no generation, no model calls.

## Conventions / things to know

- **TDD.** Tests live in `packages/engine/test`. Write the failing test first.
- **The engine is I/O-free.** It takes `CouncilMember` adapters as an injected
  dependency and emits `CouncilEvent`s; it must never `spawn` directly. Only
  `adapters/spawn.ts` and `doctor.ts` touch `node:child_process` (plus the CLI's
  `packages/cli/src/git-diff.ts`, its git site for `--diff`).
- **Adapters are stateless** — every `ask()` is a fresh process. Debate context is
  carried in the prompt, not via CLI session memory.
- **ESM/NodeNext:** import paths use `.js` extensions even for `.ts` sources. Intentional.
- **`ask` mode must stay byte-identical** to the pre-modes behavior when there's no
  artifact. `packages/engine/test/goldens.test.ts` locks this with inline snapshots —
  if you change a base prompt, regenerate goldens deliberately (`vitest -u`), never by accident.
- **CLI terminal-output sanitizing:** `adapters/sanitize.ts` runs CLI stdout through a
  line-renderer that applies cursor moves and strips ANSI. `ranking.ts` also strips control
  chars before `JSON.parse` as a second layer.
- **Local members use Ollama's HTTP API** (`adapters/ollama-http.ts:ollamaHttpAdapter`, at
  `parseOllamaCliHost(OLLAMA_HOST)` resolved per call; local-only policy pins loopback), never `ollama run`:
  Ollama 0.40 prints the model's reasoning on stdout before the answer, which became the stored answer and
  broke every local JSON reply (recorded in `test/fixtures/recorded/`). Ordinary models get `think: false`
  (qwen3.5 thought for minutes); reasoning models (`local-deepseek`) get `think: true`, so thinking arrives
  in a separate field that is never read. The generate call is blocked in unit tests at the default port
  (`guardRealEndpoint`).
- **Structured ranking output:** the first rank attempt passes `{ jsonSchema: rankingSchema(labels) }`
  as `ask()`'s third arg; claude → `--output-format json --json-schema` (ballot read from
  `structured_output` by `parseClaudeResult`), codex → `--output-schema <file>`
  (`adapters/schema-file.ts`, the one temp-file write), agy → `--output-format json --json-schema` (it refuses the schema without json output; `structured_output` read from the envelope), ollama → the
  schema as `format` in the request body. Retries (repair on parse/invalid, plain on exit/empty) send no schema.
  Only rank, eval-judge and recheck calls get a schema — other argv is unchanged.
- **Effort** (`EFFORTS` in `types.ts`: `low|medium|high|xhigh|max`) is applied at roster
  construction: `buildRoster(ids, effort)`. claude → `--effort`, codex →
  `-c model_reasoning_effort=`, gemini → `agy --effort`; local models ignore it. All three
  CLIs accept the five levels verbatim (verified via `--help` / the codex enum). It is
  NOT in `CouncilOptions`.
- **Member hygiene:** claude gets `--no-session-persistence`, codex `--ephemeral`
  (`COUNCIL_KEEP_SESSIONS=1` disables). Neutral is the default (`COUNCIL_NEUTRAL=0` disables; live-tested 2026-12-20)
  gives claude `--safe-mode --strict-mcp-config` and codex `--ignore-user-config`. Env is read
  in `registry.ts` at roster build. Never add `--bare` (kills OAuth) or `--tools ""` (may
  break `--json-schema`).
- **Usage reporting:** `transcript.usage` (per member per stage: elapsed, ok, tokens/cost
  if reported) + `transcript.stageTimings`, collected by `UsageLog` in `council.ts` via
  `AskOptions.onUsage`. claude runs `--output-format json` and codex `exec --json` so they
  can report tokens (`parseClaudeEnvelope` / `codexEvents`; both report tokens a failed call already spent); ollama reports `prompt_eval_count`/`eval_count`; agy reports tokens only on schema calls. A rank entry with `calls: 2` keeps the first call's failure as `retryReason`.
  `summarizeUsage` formats it for CLI/TUI/markdown; `web/public/usage.js` renders the
  same aggregation as a table in the web UI (keep the two in step).
- **Evals:** `eval.ts` (pure `runEval`/`summarizeEval`/`renderEvalMarkdown`) + `council eval`
  (`--questions`, `--judge <id|none>`, `--dry-run`, `--yes`). Single baselines are the
  answer-stage answers (no extra calls). Real runs need `--yes`; tests use `--dry-run` /
  `dryRunMember` and run the CLI with `PATH=/nonexistent` so no real CLI can be reached.
  Results: `COUNCIL_HOME/evals/<id>/` via `store.ts:saveEval`.
  `council eval --suite review` (`review-eval.ts`, `cli/src/review-eval.ts`) scores quick/full/solo
  diff review on the labelled `evals/review/` patches; labels never reach a prompt, the estimate is
  the first stderr line, a real run needs `--yes`, and it rejects `--questions/--judge/--rounds/--chairman/--mode/--quick`.
  `--fixture/--arms/--chair/--solo` select a plan (arms run canonical, rotated by fixture index; solo runs `runCouncil`
  with `soloReview`); `--chair/--solo/--deadline/--chair-reserve` exit 2 for unselected arms.
  `--solo-wall-cap` (300) / `--full-wall-cap` (600) give each solo/full fixture-arm its own timer (`wallCapHit`); `--strict` exits 1
  for an arm with no review, a findings parse error or a cap hit (`strictBreaches`). Each arm records `failures` rows (`armFailures`:
  member, stage, kind, reason incl. eval-local `wall-cap`/`quick-deadline`, elapsed, one-line message; never `raw`), the report has a
  `## Failures` table, and results carry `budgets` (`reviewEvalBudgets`/`formatReviewBudgets`, also the first stderr line).
  `runMember` never dispatches on an already-aborted signal and the chair loop does not fall back after an abort.
- **MCP `review_diff`:** `council mcp --worktree <dir>` binds a worktree (`bindWorktree`/`revalidate`, checked per call) and
  registers `review_diff` (strict schema, error `code`s, shares the `slots` counter with `ask_council`); it applies the
  bound root's policy via `run.ts:applyWorkspacePolicy`/`preflight`, captures strictly, saves an ordinary record. Members
  start in the root via the optional `cwd` of `buildRoster` -> `spawnStream` (never `process.chdir`).
  Per-call revalidation and the bound root's policy lookup run async probes (`isInsideGitWorktreeAsync` / `strictWorkspaceOfAsync`,
  strict env, 5 s timeout capped by the request signal and quick deadline, `SIGKILL`); abort/deadline are classified before probe
  errors; the MCP policy lookup fails closed with no sync fallback; launch binding stays sync with a 10 s timeout.
- **MCP server:** `cli/src/mcp.ts` — `council mcp` serves `ask_council` over stdio with
  `@modelcontextprotocol/server` v2 (+ zod 4). Deps (`roster`/`doctor`/`save`) are injected;
  tests use `InMemoryTransport` + `dryRunMember`. At most `MAX_ACTIVE_RUNS` runs per server; more are rejected as busy. **Never write to stdout** in code reachable
  from the MCP path — it is the protocol channel (use stderr).
  `ask_council` never saves after a client cancellation (request signal checked before the save); deadline-only quick runs still save.
- **Artifact** is threaded in full into the **answer** and **chairman** prompts; the
  **critique/review rank** prompts get it clipped to `RANK_ARTIFACT_CLIP_CHARS` (8k) so
  reviewers can rank down unsupported findings; ask/decide rank and debate never see it.
  Embedded answers are clipped at `ANSWER_CLIP_CHARS`.
- **CLI quirks** (pinned in adapters): the `gemini` member runs via `agy -p`
  (Antigravity) — verified to emit clean stdout under a piped/subprocess non-TTY, so no
  PTY shim or trust flag is needed. claude/codex get the prompt on **stdin**
  (`claude -p`, `codex exec -`; live-verified 2026-12-20; local members send it in the HTTP body) — no per-arg
  size limit and not visible in `ps`. agy stays on argv: its stdin mode is undocumented stream-json.
- **Local models share a concurrency group.** Every Ollama member sets
  `concurrencyGroup: "ollama"`; `runStageConcurrently` runs members of one group **one
  at a time** (others stay parallel) so two large local models never co-load. The gate
  is per-stage (answer + rank + debate). Default roster includes one local voice (`local-qwen`);
  `local-deepseek`/`local-gemma` are opt-in via `--members`/UI.
- **Reasoning models** (`reasoning: true`, e.g. `local-deepseek`) may still emit `<think>…</think>`.
  `think.ts:stripThink` removes it. The engine strips reasoning members' **stored
  answers** (so think text never reaches chairman/debate prompts); `ranking.ts` strips
  **unconditionally** in `extractJson` (safe no-op otherwise) so stray braces in a think
  block can't break ranking JSON.
- **Dissent output:** judgment-mode chairman emits `## Verdict / ## Points of
  contention / ## Dissent`; the engine parses it once (`dissent.ts:parseVerdictSections`)
  and emits `chairman_verdict.sections` (CLI/web render from that, never re-parsing).
  `ask` mode is unaffected. `decide` instead emits five headings (Verdict, Deciding constraint,
  Evidence that would change it, Points of contention, Dissent), parsed by
  `dissent.ts:parseDecideSections` (any order, H2/H3, code blocks ignored, `disposition` only from an
  explicit `Recommend:`/`Hold:` prefix); its `verdictSections` always carries `verdict`, which is the
  discriminator the renderers use. Legacy records are not migrated.
- **No ballots, no ranking claims:** whenever the leaderboard is empty (two members, quick, failed ballots) the chair
  prompt says roster order; outside `ask` it also says `DISAGREEMENT: unknown` and asks for contention from the responses themselves. Telling it
  "best-first" and "low" made it report no disagreement between opposite answers.
- **Partial ballots:** a member whose ballot was unreadable (parse/invalid/empty) leaves debate but may still chair; exit/timeout
  failures may not. A member no ballot ranked scores the middle (`aggregate`), not 0.
- **Verdict neutrality:** reviewers never rank their own answer (self-exclusion in
  `rankMembers`); ranking is skipped under 3 ok members; the chairman is fed an
  anonymized `AnonCouncilView` (answers as *Response A/B/C…* in rank order, member
  names stripped, dissent note genericized) so no member id reaches its prompt. The
  transcript still records real ids/answers — only the prompt is anonymized.
- **Adding a model:** one adapter file in `adapters/` + one entry in
  `MEMBER_REGISTRY` (`registry.ts`) — that drives `ALL_MEMBERS`, `buildRoster`, CLI
  `--members`, and the web `/members` checkboxes. **One exception:** `doctor.ts` keeps
  its own `CHECK` map (member id → probe cmd), so add a matching entry there too
  (every `local-*` id → `ollama`; `gemini` → `agy`). A new local member also needs a `localModelTag` entry (`registry.ts`).
- **Persistence:** runs save to `COUNCIL_HOME ?? ~/.council`/`runs/<runId>.{json,md}`
  via `adapters/store.ts` — one of the fs-I/O sites (engine core stays pure; the
  caller supplies the `runId`). CLI saves by default (`--no-save` to skip, skips
  cancelled runs); web saves only when `COUNCIL_WEB_SAVE` is non-empty (unset or empty disables; no workspace metadata, like MCP `ask_council`; both bound MCP tools, `review_diff` and the `recheck_diff` child, write it). `council follow`
  reuses a saved run's verdict as context. runIds are validated/path-contained;
  writes use `wx` + `0600`. Diff runs add an optional `artifactSource` to the record.
- **Multi-file input:** repeatable `--file` (literal paths) goes through `file-capture.ts`: each
  path must resolve inside the workspace (no symlinks, no nested git, regular UTF-8 file, no
  duplicates), is framed with a `=== FILE ... ===` header, and the 24k total includes headers.
  Recorded as `artifactSource: { kind: "files" }`; `follow` reuses the snapshot and discloses clipping.
- **Workspace policy:** `council workspace policy` (`main.ts`); store in
  `adapters/policy-store.ts` (another fs-I/O site, the account home is injected via
  `RunDeps.policyHome`/`McpDeps`/`buildApp`, never `HOME`); pure `policy.ts`; local-only runs use
  `adapters/ollama-http.ts` (the HTTP adapter, no spawn). `index.ts` is only the bootstrap; `main.ts` is testable.
  Enforcement is at the top of `runCommandInner`; MCP `ask_council`/web/eval/TUI refuse (`review_diff` applies its worktree's policy). Every CLI `--diff`
  (policy or not) resolves refs and captures with the strict git env (no inherited `GIT_*`,
  no textconv) and only from the checked workspace's top-level; an unresolved workspace exits 2.
- **Profiles (CLI-only):** named configs (mode/members/effort/chairman/rounds) save to
  `COUNCIL_HOME ?? ~/.council`/`profiles/<name>.json` via `adapters/profile-store.ts`
  (another fs-I/O site; pure `Profile` type + `validateProfileName`/`isValidProfile`
  in `profile.ts`). Command surface is `council profile save|load|list|delete|show`.
  `load` merges the profile **under** the user's flags by re-parsing
  `[...profileToArgv(profile), ...cliRest]`, so CLI flags win (last-wins in `parseArgs`).
  `parseArgs` stays sync/fs-free (records the action only); `main()` does the async load.
  No engine-orchestration / TUI / web changes — additive: one pure module + one adapter.
  Names match `^[a-z0-9_-]+$`, path-contained; saves use `0600`/`0700`.
- **Workspace-scoped follow.** CLI runs record `RunRecord.workspace` (`git-diff.ts:workspaceOf`);
  `followCommand` (in `cli/src/run.ts`) picks `latestRun(r => r.workspace === here)` unless
  `--run`, prints `following …` before the probe, and reuses the parent's members unless
  the user typed `--members` (`Args.membersGiven` on the raw argv) or an explicit `--profile` sets them.
  A parent from another workspace is refused (exit 2) when that workspace has a policy, it can't be
  verified, or the parent has no workspace while any policy exists (`parentPolicyBinds`).
- **Quick answer cutoff.** `CouncilOptions.answerCutoffMs` (answer stage only) aborts members still
  running with `timeout`/`cutoff` and sets `Transcript.cutoffMembers`; `defaultChairReserveSec`
  (`config.ts`) and `--chair-reserve` size it in the CLI, MCP uses the default
  (`McpDeps.quickAnswerCutoffMs` is a test override). Quick runs only.
- **Tiered member timeout + lifecycle events.** `member-run.ts` bounds each call
  by no-output grace / idle / hard-ceiling (`MEMBER_FIRST_OUTPUT_GRACE_MS`,
  `MEMBER_IDLE_TIMEOUT_MS`, `CouncilOptions.timeoutMs`); `kind:"timeout"` carries
  a structured `timeoutReason`. Real adapters set `reportsSpawn` and call `AskOptions.onSpawn`
  (from `spawnStream`, after the spawn-slot wait), so the windows start at spawn; members
  without it (mocks) are timed from the call. `runCouncil` emits `member_start` (at spawn for
  `reportsSpawn` members, so a member waiting for a spawn slot still shows queued) + a single
  terminal per member per stage, and `stage_start.members` for answer/rank/debate;
  consumers (CLI heartbeat in `cli/src/heartbeat.ts`, web badges) derive state
  with no sequential inference. Cancel-while-queued ⇒ `member_error{cancelled}`,
  no `member_start`, no spawn.
- **Context files:** `--context-file` (CLI, diff selectors only) appends working-tree files after the patch in one
  24k artifact. Every git-diff run (CLI and MCP) passes `CouncilOptions.findingsPatch` (Git's patch, without the
  header, whose Omitted names are verbatim) and findings validate against it; `CouncilOptions.contextFiles` (CLI and MCP `review_diff`)
  gates the new prompt lines (`contextFilesNote`, `CONTEXT_RANK_NOTE`).
  `cli/src/review-plan.ts` prepares a git-diff review plan (capture, attachments, preflight, exact opening prompt via the engine's `openingPrompt`,
  rank clip via `rankArtifactExcerpt`) and its `sha256:` fingerprint: CLI `--preview --json` / `--require-fingerprint` (exit 4 on mismatch)
  and MCP `review_diff` (`preview`, `requireFingerprint`, `contextFiles`; `FINGERPRINT_MISMATCH`) share it; bump `PROMPT_TEMPLATE_VERSION` when a prompt template or clip rule changes.
  Every git-diff record (CLI and MCP) keeps `patchRange` (+ `contextFiles`); coverage goes through `coverageOf(record)` (over `patchSliceOf`, legacy recovery or unknown), `patchOf(record)` stays for recheck.
- **Untracked additions:** `--include-untracked --path <file>...` / MCP `includeUntracked` (worktree diff, review/critique only) review named
  untracked files as in-memory new-file sections. `git-diff.ts` validates (`validateIncludedPaths`), classifies the named paths with strict
  NUL-delimited queries pinned to HEAD (fail closed), diffs only the tracked subset, reads each addition through `file-capture.ts:readContained[Async]`
  and renders it with `renderAddition` (no `index` line) inside `patchRange`; no `numstat`, nothing staged. Every capture runs read-only
  (`RO_ENV`, `diff.autoRefreshIndex=false`). `GitDiffSource.includeUntracked/untrackedAdded` and the plan's fingerprint carry the manifest only when opted in.
  Recheck: `captureRecheck({untrackedAdded})` leaves manifest paths out of the pathspec and re-reads them (`ignored`/`unsafe` settle `cant_tell`); `follow` reuses the snapshot.
- **Findings:** only for diff + review/critique. The CLI sets `artifactKind: "git-diff"`
  only for a git-diff source (CLI, or MCP `review_diff`; never web/follow-ups); the chairman prompt then asks for a findings block, which is
  extracted and checked against the patch in the same call (no retry, no extra calls).
  Coverage lines come from `coverageOf` for the PR text, saved `.md` and MCP `review_diff`. `transcript.verdict` is prose only; `chairmanRaw` keeps the raw reply. Goldens in
  `goldens.test.ts` lock the chair prompt with and without the kind. `--format pr` prints
  `renderPrMarkdown` on stdout and everything else on stderr.
- **Recheck (CLI and MCP `recheck_diff`):** `council review --recheck <run-id> --finding <n|1,3|all>` (`cli/src/recheck.ts` is the
  thin wrapper; `cli/src/recheck-op.ts` is the shared `prepareRecheck`/`executeRecheck`; `captureRecheck`/`captureRecheckAsync`
  in `git-diff.ts` diff the parent's pinned `baseSha` to the worktree over the selected
  literal paths, strict env). At most one `runMember` call, no retry; `#n` is the 1-based index into the saved
  `findings.items`. A definite status needs a cited new-side/context line inside the finding's own matched change region
  (`recheck.ts:matchRegion`; no match settles `cant_tell` before any call, record fields `citationScope`/`calls`/`reasonCode`/`region`), else
  `cant_tell`; missing evidence is `cant_tell` and never `resolved`. An undone edit (`undoneRegion`, `region.undone`) is never settled as
  resolved without a call: the model judges the restored base lines, renumbered to the current file, under the same citation rule. Exits 0 all resolved, 3 otherwise, 1 member
  failure, 2 refusals. Saved as `RunRecord{kind:"recheck", parentRunId, recheck}`; implicit `follow` skips it.
  MCP `recheck_diff` (worktree-bound; shares `slots`, 120 s deadline, `CANCELLED`/`DEADLINE_EXCEEDED`, no provider stderr) uses the
  same operation (it runs readiness for the chosen member only when evidence must be sent); web/TUI do not support it.
- **Evidence follow-up (CLI only):** `council follow --run <id> --file|--context-file ...` (`Args.evidence`, in argument order, at most 32) on a
  structured `Hold` decide parent (`follow-up.ts:evidenceRefusal`; refusals exit 2 before any file is opened). The contained reader
  takes `{budget: evidenceBudget(parent), reportIds}` (`=== REPORT Rn FILE ...`), `composeEvidenceArtifact` never clips (head + reports, then
  optional prior context whole, then the snapshot whole or a stated omission), the run is `decide` with `CouncilOptions.evidenceReportIds`; the chair
  adds `## Evidence assessment` (`dissent.ts:extractEvidenceAssessment`, `Transcript.evidenceAssessment`, no retry). Record: `question` is the parent's,
  `artifactSource: {kind:"evidence"}`. Exits: valid assessment 0, malformed 1, single-member/no verdict 3. Plain follow of such a child discloses a clipped snapshot.
- **Solo diff review (CLI and MCP `review_diff`):** `CouncilOptions.soloReview` is set by `run.ts` for `review`/`critique` of a
  git-diff source with exactly one dispatchable member (after dedupe and preflight). One answer-stage call with
  `soloDiffPrompt` (`reviewSoloPrompt` stays byte-identical), findings grounded as for the chair, no
  rank/debate/chair/cutoff. `outcome: "solo_review"`, `Transcript.soloReview`; exits 0 (any format), 1 for a
  failure or a findings-only reply. Recheck and follow accept it as a parent.
- **Unranked fallback:** zero valid initial ballots with >=2 usable openings (not quick, not aborted)
  sets `Transcript.rankingFallback: "no_valid_ballots"`, emits `rankings{fallback}` (note `UNRANKED_NOTE`
  from `outcome.ts`; `web/public/usage.js` keeps a tested copy), skips debate/re-rank, and makes one chair
  attempt via `selectQuickChairman` over usable openers (prompt: `chairman(..., noBallots)`). Every verdict
  records `chairInputMemberIds`, which drive the PR `Contributors` footer and `### Warnings`.
- **Quick pass:** `CouncilOptions.quick` skips rank/debate (`rounds` ignored) and allows one
  chairman attempt chosen by `chairman.ts:selectQuickChairman` (fixed chair, or `DEFAULTS.chairman`
  when voted, if ok; else first ok member; no fallback). `Transcript.quick` / `RunRecord.deadlineSec`
  record it. The deadline is CLI-only (`run.ts`): a timer on the run's AbortController sets
  `deadlineHit`, which rewrites the cancelled error to `deadline reached after <s>s`, and the run
  is saved. Exit codes for every run: 0 verdict, 3 no verdict but answers, 1 none; Ctrl-C keeps
  130/143/129 (a non-zero return overrides `process.exitCode`). MCP `quick` has its own 120 s timer.
- **Outcome / single answer (CLI + MCP only):** `Transcript.outcome` is always set;
  `CouncilOptions.singleAnswer: "return"` (CLI and MCP set it, web/TUI/eval don't) skips
  rank/debate/chair when <2 usable answers and yields `singleMemberAnswer`. Helpers in
  `outcome.ts`; exits: verdict 0, single-member 0 (`--format pr` 3), no_verdict 3, failed 1.
  `--json` sends progress to stderr, one JSON document to stdout.
- **Log filters / default profile / MCP:** `council log --search/--mode/--since/--member/--limit`
  (`cli/src/log-filter.ts`, over `listRunSummaries(match)`, which keeps only matching summaries); default profile pointer is
  `profiles/.default` (`profile default <name>|--clear`, `--profile`, `--no-profile`,
  `withProfile` in `profile-args.ts`); `council log <id> --json` prints the whole saved record (`JSON.stringify(record, null, 2)`,
  one trailing LF; exit 0 for any loadable record, 1 `no such run`/`could not read saved run`, 2 for no id, extra words, an invalid id
  or `--format pr`; no Git, policy or readiness probes); MCP has `preview_council` (availability + `localChecks`) and
  `ask_council.noSave`.
- **Local readiness:** `doctor.ts:checkLocalReadiness(ids, {signal, privateEndpoint?, env?, budgetMs?})` returns one `LocalCheck`
  per id (`localCheckLine` is the one printed line everywhere: doctor, preflight skips/refusals, MCP `preview_council.localChecks`).
  Ordinary path: `ollama --version` + one `GET /api/tags` at `parseOllamaCliHost(OLLAMA_HOST)` (Ollama's own rules, base path kept; the tag is
  `localModelTag`, read at call time, empty `COUNCIL_LOCAL_MODEL` = unset). An unparseable value is preflight `config` -> MCP `CONFIG_INVALID`. Private path (local-only policy): loopback `/api/status` then `/api/show` per pin, no CLI.
  Never any generate/pull/chat. `RunDeps.readiness`/`McpDeps.readiness` are optional (absent: version probe only, no HTTP) and
  real only in the real deps. The ordinary (non-private) check is one engine helper, `doctor.ts:checkOrdinaryMembers(ids, {doctor, readiness}, signal)`
  (`checked` | `config_invalid` | `aborted`; dedupe, hosted + local probes in parallel): CLI `preflight`, MCP `ask_council`/ordinary
  `preview_council` and web `POST /run` (`AppOptions.readiness`) all call it, so skip reasons agree; `run.ts:checkMembers` keeps the private path.
  MCP refusals are `{code, message}` (`POLICY_REFUSED`, `CONFIG_INVALID`, `NO_USABLE_MEMBERS`, `PREFLIGHT_FAILED`, `CANCELLED`, `DEADLINE_EXCEEDED`);
  `preview_council` adds `targetTool`/`askCouncilBlocked`/`askCouncilBlock`. Web `POST /run` takes one member and returns `{runId, skippedMembers}`
  (`400 NO_USABLE_MEMBERS`, `500 CONFIG_INVALID`); TUI and eval do not use readiness, and recheck uses it for the chosen member only. A unit test reaching the default
  `127.0.0.1:11434` throws (`VITEST` guard), and `cli-child.ts` defaults a child's `OLLAMA_HOST` to the closed `http://127.0.0.1:9`.
- **Interactive mode:** `packages/cli/src/interactive/` is a TUI layer (Ink React) that wraps
  the same council orchestration. `session.ts` is the pure orchestrator (dependency-injected,
  React-free; re-uses the engine's `runCouncil`), and `app.tsx` is the only React entry point.
  The engine and web remain untouched. The only change to `index.ts` is a guard at `main()`
  that detects bare `pnpm council` (no arguments, TTY attached) and routes to interactive mode.
  New runtime deps: `ink`, `react`, `ink-text-input`, `ink-select-input`.

## Testing the real CLIs

Dispatcher tests drive `main()` in-process through `packages/cli/test/helpers/main-harness.ts` (temp
store and policy homes, EOF stdin, fail-closed provider doubles, a `process.exit` sentinel; it restores
env, stdin, cwd and signal listeners). Real children live only in `*.subprocess.test.ts` (vitest project
`cli-subprocess`: forks, 2 workers, 30 s tests / 10 s hooks, a 20 s watchdog per child, run after `unit`)
and launch only through `test/helpers/cli-child.ts`: at most 15 per run, counted at teardown and guarded by
`launch-guard.test.ts`. They spawn `test/cli-entry.ts` (the real `main()` with a temp policy home) or a
`test/fixtures/` entry, and the shipped `src/index.ts` only for `log` cases, which never read the policy
store. Unit tests default to 5 s tests / 10 s hooks; a test that needs real time keeps a named budget.

Any test that can reach `POST /run`, `runCouncil` with a real roster, or the CLI entry point
must run with `PATH=/nonexistent` (see `web/test/app.test.ts`, `cli/test/eval-cli.test.ts`):
a request that slips past validation then fails preflight instead of spending.

Real council runs cost subscription usage. Keep live tests **small** (one-sentence
questions, tiny artifacts, `--rounds 0`, reduced `--members`). The local (`ollama`)
member is free — prefer it when validating mechanics.
