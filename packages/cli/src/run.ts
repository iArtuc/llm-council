import { realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import {
  ALL_MEMBERS, buildRoster, CANCELLED_ERROR, CouncilEvent, CouncilMember, CouncilMode, DEFAULTS, doctor, DoctorResult, Effort,
  MAX_ARTIFACT_CHARS, MODE_DEFAULT_EFFORT, Transcript, buildRunRecord, findingsBodyLines, listRunSummaries,
  loadRun, makeRunId, renderPrMarkdown, renderRunMarkdown, resolveArtifact, runCouncil, saveRun, validateArtifactSize,
  summarizeUsage, defaultChairReserveSec, RANK_MIN_MEMBERS, anyPolicy, applyPolicy, readPolicy, PolicyError, WorkspacePolicy, OllamaEndpoint, parseOllamaHost, verifyLocalOllama, localOnlyRoster, LOCAL_ONLY_MODELS, ArtifactSource, SkippedMember, latestRun, composeFollowupArtifact, followupSnapshot, snapshotDisclosed, Profile, failureLine, runOutcome, skippedLine, stageFailures, usableAnswerIds, soloReviewLines,
  parseUnifiedDiff, UNRANKED_NOTE, EvidenceSource, evidenceBudget, evidenceCriteria, evidenceRefusal, composeEvidenceArtifact, checkLocalReadiness, localCheckLine, localModelTag, parseOllamaCliHost, LocalCheck,
} from "@council/engine";
import { captureDiff, DiffCapture, formatOversize, formatPreview, GitDiffError, hasUncommittedChanges, hasUncommittedChangesAsync, resolveDiffCandidate, resolveDiffCandidateAsync, strictWorkspaceOf, strictWorkspaceOfAsync, validateIncludedPaths, WorkspaceError, workspaceOf } from "./git-diff.js";
import { captureFiles, CONTEXT_HEADING, FileCapture, FileCaptureError, formatFileOverflow, formatFilePreview } from "./file-capture.js";
import { DEFAULT_LOG_LIMIT, matchRun } from "./log-filter.js";
import { installStopHandlers } from "./stop.js";
import { Args, parseArgs } from "./args.js";
import { blockedExit, captureReview, prepareReviewPlan, ReadyPlan, ReviewCapture } from "./review-plan.js";
import { checkMembers, ordinaryHostError, preflight } from "./preflight.js";
export { checkMembers, isLocalId, ordinaryHostError, preflight } from "./preflight.js";
export type { MemberCheck, Preflight } from "./preflight.js";
import { CLI_HEARTBEAT_INTERVAL_MS, CLI_HEARTBEAT_THRESHOLD_MS, fmtElapsed, formatHeartbeat } from "./heartbeat.js";

/** Thrown instead of process.exit so the run path can return an exit code (and be driven in-process by tests). */
class Exit extends Error {
  constructor(readonly code: number) { super(`exit ${code}`); }
}

export interface RunDeps {
  roster(ids: string[], effort: Effort, cwd?: string): CouncilMember[];
  doctor(ids: string[], signal: AbortSignal): Promise<DoctorResult[]>;
  /** Local-member readiness (daemon, installed model) without generating. Absent: local members get the version probe only. */
  readiness?(ids: string[], opts: { signal?: AbortSignal; privateEndpoint?: OllamaEndpoint }): Promise<LocalCheck[]>;
  cwd: string;
  /** console.log-style: one line per call. */
  out(s: string): void;
  /** console.error-style. */
  err(s: string): void;
  /** Account home that holds workspace policies (absent: the OS account's home; HOME is never read). */
  policyHome?: string;
  /** Test override of the recheck's 120 s deadline (ms). */
  recheckDeadlineMs?: number;
  /** Test hook: the members `council eval --suite review --dry-run` uses instead of `dryRunMember`. */
  reviewEvalMember?: (id: string) => CouncilMember;
  /** Local-only runs: loopback Ollama over HTTP (absent: the real adapter). */
  localOllama?: {
    verify(endpoint: OllamaEndpoint, tags: string[], signal: AbortSignal): Promise<void>;
    roster(ids: string[], endpoint: OllamaEndpoint): CouncilMember[];
  };
}

export const accountHome = (deps: Pick<RunDeps, "policyHome">): string => deps.policyHome ?? userInfo().homedir;

/** `unresolved` is why the workspace could not be resolved (set only on the lenient no-policy fallback). */
export interface WorkspaceState { workspace: string; policy: WorkspacePolicy | null; unresolved?: string }

/** Where a command runs and the policy that binds it, or a refusal message. A workspace that cannot be
 *  resolved is only tolerated (falling back to cwd) while no policy exists for the account to hide. */
export async function resolveWorkspacePolicy(deps: Pick<RunDeps, "cwd" | "policyHome">): Promise<WorkspaceState | { error: string }> {
  const home = accountHome(deps);
  let workspace: string;
  try {
    workspace = strictWorkspaceOf(deps.cwd);
  } catch (e) {
    if (!(e instanceof WorkspaceError)) throw e;
    if (await anyPolicy(home)) return { error: `Cannot verify workspace policy (cannot resolve workspace: ${e.message})` };
    return { workspace: workspaceOf(deps.cwd), policy: null, unresolved: e.message };
  }
  try {
    return { workspace, policy: await readPolicy(home, workspace) };
  } catch (e) {
    if (e instanceof PolicyError) return { error: `Cannot verify workspace policy (${e.message})` };
    throw e;
  }
}

/** resolveWorkspacePolicy for the review path: strict async discovery (the shared 5 s probe timeout, as MCP uses), killed by `signal`
 *  (an abort rejects with the AbortError). A discovery miss falls back to the real cwd, so a plain directory still fails at capture. */
export async function resolveWorkspacePolicyAsync(deps: Pick<RunDeps, "cwd" | "policyHome">, signal: AbortSignal): Promise<WorkspaceState | { error: string }> {
  const home = accountHome(deps);
  const real = (dir: string) => realpath(dir).catch((e: Error) => { throw new WorkspaceError(e.message); });
  let workspace: string;
  try {
    workspace = (await strictWorkspaceOfAsync(deps.cwd, { signal })) ?? (await real(deps.cwd));
  } catch (e) {
    if (!(e instanceof WorkspaceError)) throw e;
    if (await anyPolicy(home)) return { error: `Cannot verify workspace policy (cannot resolve workspace: ${e.message})` };
    return { workspace: await realpath(deps.cwd).catch(() => deps.cwd), policy: null, unresolved: e.message };
  }
  try {
    return { workspace, policy: await readPolicy(home, workspace) };
  } catch (e) {
    if (e instanceof PolicyError) return { error: `Cannot verify workspace policy (${e.message})` };
    throw e;
  }
}

type PolicyInput = { members: string[]; chairman: Args["chairman"]; noSave: boolean };
export type AppliedPolicy = PolicyInput & { dropped: string[]; localEndpoint?: OllamaEndpoint };

/** The policy's member/chair/save rules, plus the loopback endpoint a local-only policy needs; or a refusal message. */
export function applyWorkspacePolicy(policy: WorkspacePolicy, input: PolicyInput): AppliedPolicy | { error: string } {
  const applied = applyPolicy(policy, input);
  if ("error" in applied) return applied;
  if (!policy.localOnly) return applied;
  try { return { ...applied, localEndpoint: parseOllamaHost(process.env.OLLAMA_HOST) }; }
  catch (e) { return { error: `Workspace policy could not verify local Ollama (${(e as Error).message})` }; }
}

export const realDeps: RunDeps = {
  roster: buildRoster,
  doctor: (ids, signal) => doctor(ids, { signal }),
  readiness: (ids, opts) => checkLocalReadiness(ids, opts),
  cwd: process.cwd(),
  out: (s) => console.log(s),
  err: (s) => console.error(s),
  policyHome: userInfo().homedir,
};

/** How long a non-TTY stdin may stay silent before it is treated as "no artifact". */
const STDIN_FIRST_BYTE_MS = 2000;

/** Read a piped artifact. A pipe that is open but silent (a script or agent harness that
 *  never closes stdin) is ignored after STDIN_FIRST_BYTE_MS instead of blocking forever. */
async function readStdin(err: (s: string) => void): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(idle);
      stdin.off("data", onData).off("end", onEnd).off("error", onError);
      stdin.pause();
    };
    const finish = (text: string | undefined) => { cleanup(); resolve(text); };
    const onError = (e: Error) => { cleanup(); reject(new Error(`cannot read stdin: ${e.message}`)); };
    const onData = (c: Buffer) => { clearTimeout(idle); chunks.push(c); };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8"));
    const idle = setTimeout(() => {
      err(`· stdin had no data after ${STDIN_FIRST_BYTE_MS / 1000}s; ignoring it (close it with < /dev/null, or use --file)`);
      stdin.destroy(); // let the process exit even though the writer never closes its end
      finish(undefined);
    }, STDIN_FIRST_BYTE_MS);
    stdin.on("data", onData).once("end", onEnd).once("error", onError);
  });
}

type MemberStatus = { state: "queued" | "running" | "done" | "failed"; startMs: number; chars: number };

/** `bodies: false` (--json) keeps progress lines only: answer/verdict text goes to the JSON, not the log. */
function makeRenderer(log: (s: string) => void, bodies = true, mode?: CouncilMode) {
  const status = new Map<string, MemberStatus>();

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of status) {
      if (s.state === "running" && now - s.startMs >= CLI_HEARTBEAT_THRESHOLD_MS) {
        log(formatHeartbeat(id, now - s.startMs, s.chars));
      }
    }
  }, CLI_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref(); // never keep the process alive on the heartbeat alone

  function render(e: CouncilEvent) {
    switch (e.type) {
      case "stage_start":
        log(`\n=== ${e.stage}${e.round ? ` (round ${e.round})` : ""} ===`);
        if (e.members && e.members.length) {
          for (const id of e.members) status.set(id, { state: "queued", startMs: 0, chars: 0 });
          log(`· queued: ${e.members.join(", ")}`);
        }
        break;
      case "member_start":
        status.set(e.memberId, { state: "running", startMs: Date.now(), chars: 0 });
        break;
      case "member_chunk": {
        const s = status.get(e.memberId);
        if (s) s.chars += e.text.length;
        break;
      }
      case "member_answer": {
        const s = status.get(e.memberId);
        const elapsed = s ? Date.now() - s.startMs : 0;
        if (s) s.state = "done";
        if (e.stage === "answer" && bodies) log(`\n[${e.memberId}]\n${e.text}`);
        // rank/debate answers are not printed (rank text is raw JSON; debate prints via debate_round)
        log(`· done: ${e.memberId} (${fmtElapsed(elapsed)})`);
        break;
      }
      case "member_error": {
        const s = status.get(e.memberId);
        if (s) s.state = "failed";
        const kindLabel = e.timeoutReason ? `${e.kind}/${e.timeoutReason}` : e.kind;
        log(e.kind === "cancelled" ? `\n[${e.memberId}] cancelled` : `\n[${e.memberId}] ERROR (${kindLabel}): ${e.message}`);
        break;
      }
      case "rankings":
        if (e.fallback) { log(`\n${UNRANKED_NOTE}`); break; }
        log("\nLeaderboard: " + e.leaderboard.map((l) => `${l.memberId}(${l.points.toFixed(2)})`).join(" > "));
        break;
      case "debate_round":
        if (!bodies) break;
        log(`\n-- revisions after round ${e.round} --`);
        for (const [memberId, text] of Object.entries(e.answers)) log(`\n[${memberId}]\n${text}`);
        break;
      case "chairman_verdict": {
        const s = status.get(e.memberId);
        if (s) s.state = "done";
        if (!bodies) break;
        const sec = e.sections ?? { verdict: e.text };
        log(`\n┌─ VERDICT (chair: ${e.memberId}) ─┐\n${sec.verdict}\n└────────────────────┘`);
        if (sec.decidingConstraint) log(`\nDeciding constraint\n${sec.decidingConstraint}`);
        if (sec.evidenceThatWouldChangeIt) log(`\nEvidence that would change it\n${sec.evidenceThatWouldChangeIt}`);
        if (sec.contention) log(`\n⚖ ${mode === "decide" ? "Points of contention" : "Contention"}\n${sec.contention}`);
        if (sec.dissent) log(`\n🔥 Dissent\n${sec.dissent}`);
        if (e.findings) log(["", "Findings", ...findingsBodyLines(e.findings)].join("\n"));
        break;
      }
    }
  }

  return { render, stop: () => clearInterval(heartbeat) };
}

/** The evidence-run lines printed after the verdict: the checked assessment, or why there is none. */
function evidenceLines(t: Transcript): string[] {
  const a = t.evidenceAssessment;
  if (a?.ok) {
    const disposition = t.verdictSections?.disposition;
    return [``, `Evidence assessment: ${a.status} (${a.reports.join(", ")})`, a.rationale, ...(disposition ? [`Updated disposition: ${disposition === "hold" ? "Hold" : "Recommend"}`] : [])];
  }
  return [``, `no assessment (${a ? a.reason : t.error ?? "no council verdict"})`, ...(a && t.verdict !== null ? [`chair disposition: ${t.verdictSections?.disposition ?? "none"}`] : [])];
}

/** The diff run's summary text (stdout for a plain preview, stderr when attachments ride along) and its size refusal, if any. */
function diffSummary(cap: DiffCapture, ctx?: FileCapture): { text: string; refusal?: string } {
  const fits = !cap.overflow && cap.chars <= MAX_ARTIFACT_CHARS;
  if (!ctx) return { text: formatPreview(cap, MAX_ARTIFACT_CHARS), ...(fits ? {} : { refusal: formatOversize(cap, MAX_ARTIFACT_CHARS) }) };
  const framed = CONTEXT_HEADING.length + 2 + ctx.chars; // "\n" + heading + "\n" + frames
  const combined = cap.chars + framed;
  const unknown = cap.overflow || !!ctx.overFile;
  const refusal = !fits ? formatOversize(cap, MAX_ARTIFACT_CHARS)
    : ctx.overFile ? formatFileOverflow(ctx, MAX_ARTIFACT_CHARS, "--context-file")
    : combined > MAX_ARTIFACT_CHARS
      ? `diff and context files are ${combined} chars combined (limit ${MAX_ARTIFACT_CHARS}: diff ${cap.chars}, context files ${framed}). Scope the diff with --path or drop a --context-file.`
      : undefined;
  const text = [
    ...formatPreview(cap, MAX_ARTIFACT_CHARS).split("\n").slice(0, -1),
    ...ctx.rows.map((r) => `context ${JSON.stringify(r.path)}  ${r.bytes} bytes, ${r.chars === undefined ? "over limit" : `${r.chars} chars`}`),
    cap.overflow ? "diff: over 8 MiB" : `diff: ${cap.chars} chars`,
    ctx.overFile ? "context files: over limit" : `context files: ${framed} chars (framed)`,
    unknown ? `size: over limit / ${MAX_ARTIFACT_CHARS}` : `size: ${combined} / ${MAX_ARTIFACT_CHARS} (combined)`,
  ].join("\n");
  return { text, ...(refusal ? { refusal } : {}) };
}

/** Runs one council and returns the process exit code (never calls process.exit). */
/** An evidence follow-up's extras: the saved source, the report ids the chair may cite, and the parent's question the record keeps. */
export interface EvidenceRun { source: EvidenceSource; reportIds: string[]; question: string }

export async function runCommand(args: Args, deps: RunDeps = realDeps, parentMode?: CouncilMode, artifactOverride?: string, parentRunId?: string, evidence?: EvidenceRun): Promise<number> {
  try {
    return await runCommandInner(args, deps, parentMode, artifactOverride, parentRunId, evidence);
  } catch (e) {
    if (e instanceof Exit) return e.code;
    throw e;
  }
}

async function runCommandInner(args: Args, deps: RunDeps, parentMode?: CouncilMode, artifactOverride?: string, parentRunId?: string, evidence?: EvidenceRun): Promise<number> {
  const { out, err } = deps;
  const pr = args.format === "pr";
  const log = pr || args.json ? err : out; // --format pr keeps stdout for the Markdown only; --json for the one JSON document
  const mode: CouncilMode = args.mode ?? parentMode ?? "ask";
  // The review path: a Git selector, review or critique (after the profile merge) and no artifact override. Only it
  // prepares through the shared capture, with the controller armed before workspace resolution.
  const reviewPath = !!args.diff && artifactOverride === undefined && (mode === "review" || mode === "critique");
  const structured = reviewPath && ((args.preview && args.json) || args.requireFingerprint !== undefined);
  // The run's abort controller, deadline timer and stop handlers. A review run arms them before resolving the
  // workspace, so the deadline covers preparation; any other run arms them at its preflight.
  const deadlineSec = args.deadline ?? (args.quick ? 120 : undefined);
  let deadlineHit = false;
  let startedAt = Date.now();
  let armed: AbortController | undefined;
  let cleanup = (): void => {};
  const arm = (): AbortController => {
    if (armed) return armed;
    const c = armed = new AbortController();
    startedAt = Date.now();
    const removeStopHandlers = installStopHandlers(c);
    // Wall-clock budget from the start of preparation: aborts through the same path as Ctrl-C.
    const timer = deadlineSec === undefined ? undefined : setTimeout(() => {
      if (c.signal.aborted) return; // a signal got there first: it stays a cancel
      deadlineHit = true;
      c.abort();
    }, deadlineSec * 1000);
    timer?.unref();
    cleanup = () => { removeStopHandlers(); clearTimeout(timer); };
    return c;
  };
  /** A refusal; on the review path a cancellation already under way wins (a read that failed after it is not a refusal). */
  const fail = (msg: string): never => {
    if (reviewPath && armed?.signal.aborted) throw new Exit(prepAborted());
    cleanup(); err(msg); throw new Exit(2);
  };
  /** An abort before dispatch: the deadline's own line (prefixed on the structured surfaces), else the stop signal's exit code. */
  const prepAborted = (): number => {
    cleanup();
    if (deadlineHit) { err(`${structured ? "DEADLINE: " : ""}deadline reached after ${deadlineSec}s`); return 1; }
    return Number(process.exitCode ?? 1);
  };
  for (const id of new Set(args.members)) {
    if (!ALL_MEMBERS.includes(id)) fail(`unknown member "${id}"; valid: ${ALL_MEMBERS.join(", ")}`);
  }
  // Before capture, probe or run: the record names where the run started and the policy binds the run.
  const prepController = reviewPath ? arm() : undefined;
  let ws: WorkspaceState | { error: string };
  try {
    ws = prepController ? await resolveWorkspacePolicyAsync(deps, prepController.signal) : await resolveWorkspacePolicy(deps);
  } catch (e) {
    if (prepController?.signal.aborted) return prepAborted();
    cleanup();
    throw e;
  }
  if ("error" in ws) return fail(ws.error);
  const { workspace, policy } = ws;
  let localEndpoint: OllamaEndpoint | undefined;
  const requestedMembers = args.members;
  let policyDropped: string[] = [];
  let policyError: string | undefined;
  if (policy) {
    const applied = applyWorkspacePolicy(policy, { members: args.members, chairman: args.chairman, noSave: args.noSave });
    if ("error" in applied) {
      // A structured diff preview reports the refusal as a blocked plan below; everything else exits 2.
      if (!(reviewPath && args.preview && args.json)) return fail(applied.error);
      policyError = applied.error;
    } else {
    args = { ...args, members: applied.members, chairman: applied.chairman, noSave: applied.noSave };
    localEndpoint = applied.localEndpoint;
    policyDropped = applied.dropped;
    if (applied.dropped.length) err(`note: workspace policy: ${applied.dropped.join(", ")} left out (not local)`);
    err(`Workspace policy active: members=${args.members.join(",")} chair=${args.chairman.mode === "voted" ? "voted" : args.chairman.id} save=${args.noSave ? "off" : "on"}`);
    }
  }
  let artifact = artifactOverride;
  let artifactSource: ArtifactSource | undefined = evidence?.source;
  let findingsPatch: string | undefined;
  let contextFiles = false;
  let plan: ReadyPlan | undefined;
  if (reviewPath) {
    const c = prepController!;
    try {
      // One artifact source: stdin is never read here.
      if (ws.unresolved !== undefined) fail(`--diff: cannot resolve workspace (${ws.unresolved})`);
      let selector = args.diffSelector;
      let base = args.base;
      let parts = [...args.questionParts];
      const cand = args.diffRefCandidate;
      if (cand) {
        try {
          ({ selector, base, parts } = await resolveDiffCandidateAsync(cand, parts, selector, deps.cwd, base, c.signal));
        } catch (e) {
          if (e instanceof GitDiffError) fail(e.message);
          throw e;
        }
      }
      args = { ...args, question: parts.join(" ") || undefined };
      if (args.includeUntracked) {
        // Checked here, not in args.ts: `--diff <ref>` only becomes a base selector above.
        if ((selector ?? "worktree") !== "worktree") fail("--include-untracked needs the worktree diff, not --staged or a base ref");
        try { validateIncludedPaths(args.paths); } catch (e) { if (e instanceof GitDiffError) fail(e.message); throw e; }
      }
      const capInput = {
        workspace, selector: selector ?? "worktree", base, paths: args.paths, contextFiles: args.contextFiles, contextCwd: deps.cwd, contextFlag: "--context-file",
        ...(args.includeUntracked ? { includeUntracked: true } : {}),
      };
      // Diagnostics from the capture, as the diff run has always printed them (stderr).
      const notes = async (diff: DiffCapture): Promise<void> => {
        if (!args.includeUntracked && args.paths.length && diff.source.omitted.untracked.length) err("note: a named path is untracked and not reviewed: add --include-untracked to review it");
        if (selector === "base" && await hasUncommittedChangesAsync(workspace, args.paths, { strict: true, workspace, signal: c.signal })) {
          err("note: uncommitted changes are not included; use --diff without a ref to review them");
        }
      };
      let captured: ReviewCapture | undefined;
      if (args.preview && !structured) {
        // Plain preview: the one capture only, never a probe or a roster.
        const r = await captureReview(capInput, c.signal);
        if (r.diff) await notes(r.diff);
        if (r.status === "blocked" && !r.diff) return fail(r.message);
        const sum = r.diff && (!args.contextFiles.length || r.files) ? diffSummary(r.diff, r.files) : undefined;
        if (r.status === "blocked" && !sum) return fail(r.message);
        if (sum) out(sum.text);
        if (sum?.refusal) { cleanup(); out(sum.refusal); return 2; }
        if (r.status === "blocked") return fail(r.code === "NO_TEXT_HUNKS" ? `NO_TEXT_HUNKS: ${r.message}` : r.message);
        cleanup();
        return 0;
      }
      const prepared = await prepareReviewPlan({
        policyError, mode: mode as "review" | "critique", ...capInput, question: args.question ?? "",
        requestedMembers, members: args.members, policyDropped, localEndpoint, policy: policy ? { localOnly: policy.localOnly } : null,
        chairman: args.chairman, effort: args.effort, quick: args.quick, rounds: args.rounds, deadlineSec: deadlineSec ?? null,
        chairReserve: args.chairReserve, noSave: args.noSave, includePreviewText: args.includePreviewText,
        signal: c.signal, deadlineHit: () => deadlineHit,
        ...(structured ? {} : {
          onCapture: async (r: ReviewCapture) => {
            captured = r;
            if (!r.diff) return;
            await notes(r.diff);
            if (r.files) err(diffSummary(r.diff, r.files).text);
          },
        }),
      }, deps);
      if (prepared.status === "blocked") {
        const first = prepared.blockers[0];
        if (structured) {
          cleanup();
          for (const b of prepared.blockers) err(`${b.code}: ${b.message}`);
          if (args.preview) out(JSON.stringify(prepared.preview, null, 2));
          return blockedExit(prepared);
        }
        // An ordinary run keeps its own bare messages.
        switch (first.code) {
          case "DEADLINE": cleanup(); err(first.message); return 1;
          case "NO_USABLE_MEMBERS":
            if (prepared.pin !== undefined) return fail(prepared.pin);
            cleanup();
            for (const s of prepared.skipped ?? []) err(skippedLine(s));
            err("Council failed: no working member CLIs");
            return 1;
          case "DIFF_TOO_LARGE": return fail((captured?.diff && diffSummary(captured.diff, captured.files).refusal) || first.message);
          case "NO_TEXT_HUNKS": return fail(`NO_TEXT_HUNKS: ${first.message}`);
          default: return fail(first.message);
        }
      }
      if (args.preview) { cleanup(); out(JSON.stringify(prepared.preview, null, 2)); return 0; }
      if (args.requireFingerprint !== undefined && prepared.fingerprint !== args.requireFingerprint) {
        cleanup();
        err(`fingerprint mismatch: expected ${args.requireFingerprint}, prepared ${prepared.fingerprint}`);
        return 4;
      }
      plan = prepared;
      ({ artifact, artifactSource, findingsPatch, contextFiles } = prepared);
    } catch (e) {
      if (e instanceof Exit) throw e;
      if (c.signal.aborted) return prepAborted();
      cleanup();
      throw e;
    }
  } else if (args.diff && artifactOverride === undefined) {
    // ask/decide with --diff keep this capture path (no findings, so no hunk gate and no root working directory).
    if (ws.unresolved !== undefined) fail(`--diff: cannot resolve workspace (${ws.unresolved})`);
    let selector = args.diffSelector;
    let base = args.base;
    let parts = [...args.questionParts];
    const cand = args.diffRefCandidate;
    if (cand) {
      try {
        ({ selector, base, parts } = resolveDiffCandidate(cand, parts, selector, deps.cwd, base, true));
      } catch (e) {
        if (e instanceof GitDiffError) fail(e.message);
        throw e;
      }
    }
    args = { ...args, question: parts.join(" ") || undefined };
    if (args.includeUntracked) {
      // Checked here, not in args.ts: a profile can set the mode, and `--diff <ref>` only becomes a base selector above.
      fail("--include-untracked only applies to review and critique");
    }
    let cap;
    try {
      // Capture only from the workspace whose policy was checked, with git's own env dropped (policy or not).
      const capOpts = { strict: true, workspace };
      cap = captureDiff({ selector: selector ?? "worktree", base, paths: args.paths }, deps.cwd, capOpts);
      if (args.paths.length && cap.source.omitted.untracked.length) err("note: a named path is untracked and not reviewed: add --include-untracked to review it");
      if (selector === "base" && hasUncommittedChanges(deps.cwd, args.paths, capOpts)) {
        err("note: uncommitted changes are not included; use --diff without a ref to review them");
      }
    } catch (e) {
      if (e instanceof GitDiffError) fail(e.message);
      throw e;
    }
    if (args.contextFiles.length > 0) {
      // Same policy-checked workspace as the diff; the attachments are working-tree copies.
      let ctx;
      try { ctx = captureFiles(args.contextFiles, deps.cwd, workspace, {}, "--context-file"); }
      catch (e) {
        if (e instanceof FileCaptureError) fail(e.message);
        throw e;
      }
      const sum = diffSummary(cap, ctx);
      if (args.preview) {
        out(sum.text);
        if (sum.refusal) { out(sum.refusal); return 2; }
        return 0;
      }
      err(sum.text);
      if (sum.refusal) fail(sum.refusal);
      artifact = `${cap.artifact}\n${CONTEXT_HEADING}\n${ctx.artifact}`;
      artifactSource = { ...cap.source, contextFiles: ctx.files }; // the range from capture still bounds the patch: attachments come after it
      findingsPatch = artifact.slice(cap.source.patchRange!.start, cap.source.patchRange!.end);
      contextFiles = true;
    } else {
    const sum = diffSummary(cap);
    if (args.preview) {
      out(sum.text);
      if (sum.refusal) { out(sum.refusal); return 2; }
      return 0;
    }
    if (sum.refusal) fail(sum.refusal);
    artifact = cap.artifact;
    artifactSource = cap.source;
    // Ground findings on Git's patch only: the header's Omitted names are verbatim and could spell a hunk.
    findingsPatch = cap.artifact.slice(cap.source.patchRange!.start, cap.source.patchRange!.end);
    }
  } else if (args.files.length > 0 && artifactOverride === undefined) {
    // One artifact source: stdin is never read here.
    if (ws.unresolved !== undefined) fail(`--file: cannot resolve workspace (${ws.unresolved})`);
    let cap;
    try { cap = captureFiles(args.files, deps.cwd, workspace); }
    catch (e) {
      if (e instanceof FileCaptureError) fail(e.message);
      throw e;
    }
    const overflow = formatFileOverflow(cap, MAX_ARTIFACT_CHARS);
    if (args.preview) {
      out(formatFilePreview(cap, MAX_ARTIFACT_CHARS));
      if (overflow) { out(overflow); return 2; }
      return 0;
    }
    err(formatFilePreview(cap, MAX_ARTIFACT_CHARS));
    if (overflow) fail(overflow);
    artifact = cap.artifact;
    artifactSource = { kind: "files", files: cap.files };
  } else if (artifact === undefined) {
    artifact = resolveArtifact({ stdinContent: await readStdin(err) });
  }
  if (artifact) {
    try { validateArtifactSize(artifact, MAX_ARTIFACT_CHARS); }
    catch (e) { fail(String((e as Error).message)); }
  }
  if ((mode === "critique" || mode === "review") && !artifact) fail(`${mode} mode requires an artifact (--file or stdin)`);
  if (!args.question && !artifact && (mode === "ask" || mode === "decide")) {
    fail('Usage: council [ask|critique|review|decide] "question" [--file f] [--effort ...] [--rounds ...] [--chairman ...] [--members ...] [--no-save] [--json]');
  }

  const effort: Effort = args.effort ?? (args.quick ? "low" : MODE_DEFAULT_EFFORT[mode]);
  if (args.quick && args.rounds !== DEFAULTS.rounds) err("quick: --rounds ignored");
  // Installed before the doctor preflight so a signal there kills the version probes too.
  const controller = arm();

  const aborted = (): number => {
    cleanup();
    if (deadlineHit) { err(`deadline reached after ${deadlineSec}s`); return 1; }
    return Number(process.exitCode ?? 1);
  };
  const pf = plan ?? await preflight(args.members, localEndpoint, effort, controller.signal, deps);
  if ("aborted" in pf) return aborted();
  if ("error" in pf) { cleanup(); return fail(pf.error); }
  const { usable, skippedMembers, roster } = pf;
  for (const s of skippedMembers) err(skippedLine(s));
  if (usable.length < 1) { cleanup(); err("Council failed: no working member CLIs"); return 1; }
  if (!args.quick && typeof args.rounds === "number" && args.rounds > 0 && usable.length > 1 && usable.length < RANK_MIN_MEMBERS) {
    err(`--rounds ${args.rounds} has no effect with ${usable.length} members: ranking and debate need at least ${RANK_MIN_MEMBERS}`);
  }

  const runId = makeRunId();
  // One dispatchable reviewer on a captured git diff: one grounded review call, no council stages.
  const solo = (mode === "review" || mode === "critique") && artifactSource?.kind === "git-diff" && usable.length === 1;
  // Quick runs stop collecting answers early so the chair keeps a reserve of the deadline.
  const answerCutoffMs = args.quick && !solo
    ? Math.max(0, (deadlineSec! - (plan?.chairReserveSec ?? args.chairReserve ?? defaultChairReserveSec(deadlineSec!))) * 1000 - (Date.now() - startedAt))
    : undefined;
  // A deadline that fired after the plan was ready dispatches nothing and saves nothing.
  if (plan && controller.signal.aborted) return prepAborted();
  const events = runCouncil({
    question: args.question ?? "", mode, artifact, members: roster,
    ...(artifactSource?.kind === "git-diff" ? { artifactKind: "git-diff" as const } : {}),
    rounds: plan?.rounds ?? args.rounds, chairman: args.chairman, timeoutMs: DEFAULTS.timeoutMs, runId,
    signal: controller.signal,
    ...(args.quick ? { quick: true } : {}),
    ...(answerCutoffMs !== undefined ? { answerCutoffMs } : {}),
    singleAnswer: "return",
    ...(solo ? { soloReview: true as const } : {}),
    ...(findingsPatch !== undefined ? { findingsPatch } : {}),
    ...(contextFiles ? { contextFiles: true as const } : {}),
    ...(evidence ? { evidenceReportIds: evidence.reportIds } : {}),
  });

  // A deadline abort surfaces as the engine's "cancelled"; say what really happened.
  const settle = (t: Transcript): Transcript =>
    deadlineHit && t.error === CANCELLED_ERROR
      ? { ...t, error: `deadline reached after ${deadlineSec}s`, outcome: usableAnswerIds(t).length > 0 ? "no_verdict" : "failed" }
      : t;
  const noteChair = (e: CouncilEvent) => {
    if (args.quick && args.chairman.mode === "voted" && e.type === "member_start" && e.stage === "chairman") {
      err(`quick: no ranking, chair = ${e.memberId}`);
    }
  };

  let transcript: Transcript | null = null;
  try {
    const renderer = makeRenderer(log, !args.json && !solo, mode);
    try {
      for await (const e of events) {
        noteChair(e);
        renderer.render(e);
        if (e.type !== "done") continue;
        transcript = settle(e.transcript);
        const t = transcript;
        const failures = stageFailures(t);
        if (t.cutoffMembers) {
          const notStarted = t.cutoffMembers.filter((id) => t.errors.some((x) => x.stage === "answer" && x.memberId === id && x.kind === "cancelled"));
          const cut = t.cutoffMembers.filter((id) => !notStarted.includes(id));
          err(`cutoff: answers from ${Object.keys(t.answers).join(", ") || "none"}` +
            (cut.length ? `; ${cut.join(", ")} cut off after ${Math.round(answerCutoffMs! / 1000)}s` : "") +
            (notStarted.length ? `; ${notStarted.join(", ")} not started` : ""));
        }
        if (args.json) {
          // A signal cancel prints no JSON; a deadline hit still does.
          if (!(controller.signal.aborted && !deadlineHit)) out(JSON.stringify({ ...t, skippedMembers, stageFailures: failures }, null, 2));
        } else {
          const answered = Object.keys(t.answers);
          if (evidence) for (const l of evidenceLines(t)) log(l);
          if (t.singleMemberAnswer) log(`\nSingle-member answer (${t.singleMemberAnswer.memberId})\n${t.singleMemberAnswer.text}`);
          if (t.error && !t.verdict && answered.length === 0) err(`\nCouncil failed: ${t.error}`);
          if (!t.verdict && !t.singleMemberAnswer && !t.soloReview && answered.length > 0) log(`── no verdict: ${t.error ?? "unknown"}; answers above from ${answered.join(", ")} ──`);
          // The solo body (printed after the loop) carries its own Findings section.
          if (t.findingsResultStatus && !t.findings && !t.soloReview) log(["", "Findings", ...findingsBodyLines(undefined)].join("\n"));
          const usage = summarizeUsage(t);
          if (usage.length) log(`\n── usage ──\n${usage.join("\n")}`);
        }
        for (const f of failures) err(failureLine(f));
      }
    } finally {
      renderer.stop();
    }
  } finally {
    cleanup();
  }

  if (!transcript) return 0;
  const cancelled = transcript.verdict === null && transcript.error === CANCELLED_ERROR;
  const rec = buildRunRecord(transcript, {
    timestamp: new Date().toISOString(), mode, effort, members: usable, artifact, artifactSource, parentRunId, workspace,
    ...(evidence ? { question: evidence.question } : {}),
    ...(deadlineSec !== undefined ? { deadlineSec } : {}), skippedMembers,
  });
  if (!args.json && !pr && rec.transcript.soloReview) log(`\n${soloReviewLines(rec).join("\n")}`);
  if (!args.noSave && !cancelled) {
    try {
      const { jsonPath } = await saveRun(rec);
      err(`saved: ${jsonPath}`);
    } catch (e) {
      // A save failure must not turn a successful run into an apparent failure.
      err(`warning: could not save run: ${(e as Error).message}`);
    }
  }
  if (controller.signal.aborted && !deadlineHit) return Number(process.exitCode ?? 1); // Ctrl-C/SIGTERM/SIGHUP: keep stop.ts's code
  switch (runOutcome(transcript)) {
    case "council_verdict":
      if (pr) out(renderPrMarkdown(rec));
      return evidence && !transcript.evidenceAssessment?.ok ? 1 : 0;
    case "solo_review":
      if (pr) out(renderPrMarkdown(rec));
      return 0;
    case "single_member_answer":
      return pr || evidence ? 3 : 0; // no council verdict to paste into a PR, and no assessment to pass
    case "no_verdict":
      return 3;
    default:
      return 1;
  }
}

/** Shows one saved run (text, or PR Markdown with --format pr) or lists recent runs; returns the exit code. */
export async function logCommand(args: Args, deps: RunDeps = realDeps): Promise<number> {
  if (args.runRef && args.json) {
    let rec;
    try { rec = await loadRun(args.runRef); } catch { deps.err(`could not read saved run: ${args.runRef}`); return 1; }
    if (!rec) { deps.err(`no such run: ${args.runRef}`); return 1; }
    deps.out(JSON.stringify(rec, null, 2));
    return 0;
  }
  if (args.runRef) {
    const rec = await loadRun(args.runRef);
    if (!rec) { deps.err(`no such run: ${args.runRef}`); return 1; }
    if (args.format === "pr") {
      if (rec.transcript.verdict === null && runOutcome(rec.transcript) !== "solo_review") { deps.err(`run ${rec.runId} has no verdict: ${rec.transcript.error ?? "unknown"}`); return 1; }
      deps.out(renderPrMarkdown(rec));
    } else deps.out(renderRunMarkdown(rec));
    return 0;
  }
  const filtered = args.logSearch !== undefined || args.logSince !== undefined || args.logMember !== undefined || args.logLimit !== undefined || args.mode !== undefined;
  const filters = { search: args.logSearch, mode: args.mode, since: args.logSince, member: args.logMember };
  const now = Date.now();
  const runs = (await listRunSummaries((r) => matchRun(r, filters, now))).slice(0, args.logLimit ?? DEFAULT_LOG_LIMIT);
  if (runs.length === 0) { deps.out(filtered ? "no matching saved runs" : "no saved runs"); return 0; }
  for (const r of runs) {
    deps.out(`${r.runId}  ${new Date(r.timestamp).toLocaleString()}  ${r.mode}${r.singleMember ? ` single-member (${r.singleMember})` : ""}${r.soloReviewer ? ` one reviewer (${r.soloReviewer})` : ""}${r.quick ? " quick" : ""}  ${r.verdictLine}`);
  }
  return 0;
}

/** A parent from another workspace is bound by that workspace's policy; an unverifiable one, or (without
 *  workspace metadata) any policy for the account, counts as binding. */
async function parentPolicyBinds(home: string, workspace: string | undefined): Promise<boolean> {
  if (workspace === undefined) return anyPolicy(home);
  try { return (await readPolicy(home, workspace)) !== null; }
  catch (e) {
    if (e instanceof PolicyError) return true;
    throw e;
  }
}

/** `council follow`: parent = --run <id> (any workspace) or the newest run from this workspace; members = the parent's unless chosen. */
export async function followCommand(args: Args, deps: RunDeps, rawArgs: string[], profile: Profile | null): Promise<number> {
  const { err } = deps;
  const stop = (msg: string): number => { err(msg); return 2; };
  const ws = await resolveWorkspacePolicy(deps);
  if ("error" in ws) return stop(ws.error);
  const here = ws.workspace;
  const evidenceForm = args.evidence.length > 0;
  let parent = args.runRef
    ? await loadRun(args.runRef)
    : await latestRun((r) => r.workspace === here && r.kind !== "recheck");
  // A recheck is only a note on its review: follow-ups continue the original review (evidence needs the named decision itself).
  if (evidenceForm && parent?.kind === "recheck") return stop(evidenceRefusal(parent)!);
  if (parent?.kind === "recheck") parent = parent.parentRunId ? await loadRun(parent.parentRunId) : null;
  if (!parent) {
    return stop(args.runRef ? `no such run: ${args.runRef}` : "no saved run in this workspace; pass --run <id> (see council log)");
  }
  if (ws.policy && parent.workspace !== here) return stop("Workspace policy: follow only runs from this workspace");
  if (parent.workspace !== here && await parentPolicyBinds(accountHome(deps), parent.workspace)) {
    return stop(`Workspace policy: follow ${parent.runId} from its own workspace (${parent.workspace ?? "unknown"})`);
  }
  if (evidenceForm) {
    const refusal = evidenceRefusal(parent);
    if (refusal) return stop(refusal);
    if (profile?.mode !== undefined && profile.mode !== "decide") return stop(`evidence follow-ups run in decide mode; the profile sets mode ${profile.mode}`);
    if (ws.unresolved !== undefined) return stop(`--file: cannot resolve workspace (${ws.unresolved})`);
  } else if (!args.question) return stop('follow needs a question, e.g. council follow "what about cost?"');
  const chosen = !!parseArgs(rawArgs).membersGiven || (args.profile !== undefined && !!profile?.members?.length);
  let members = args.members;
  if (!chosen) {
    members = parent.members.filter((id) => ALL_MEMBERS.includes(id) || (err(`note: ${id} is no longer a council member; left out`), false));
    if (!members.length) return stop("none of the parent's members are available; pass --members");
  }
  let artifact: string;
  let evidence: EvidenceRun | undefined;
  if (evidenceForm) {
    const budget = evidenceBudget(parent);
    let cap;
    try { cap = captureFiles(args.evidence, deps.cwd, here, {}, "--file", { budget, reportIds: true }); }
    catch (e) {
      if (e instanceof FileCaptureError) return stop(e.message);
      throw e;
    }
    const overflow = formatFileOverflow(cap, budget);
    if (overflow) return stop(overflow);
    const composed = composeEvidenceArtifact(parent, cap.artifact);
    if (!composed.ok) return stop(`evidence and the saved Hold are ${composed.chars} chars (limit ${composed.limit}). Remove a report or trim it.`);
    artifact = composed.artifact;
    evidence = {
      question: parent.question,
      reportIds: cap.files.map((_, i) => `R${i + 1}`),
      source: {
        kind: "evidence", reports: cap.files.map((f, i) => ({ id: `R${i + 1}`, ...f })), criteria: evidenceCriteria(parent),
        snapshot: composed.snapshot, omittedContext: composed.omitted, ...(args.question ? { steering: args.question } : {}),
      },
    };
  } else artifact = composeFollowupArtifact(parent);
  const q = parent.question.replace(/\s+/g, " ").trim().slice(0, 80) || "(none)";
  err(`following ${parent.runId} (${parent.mode}, ${new Date(parent.timestamp).toLocaleDateString()}): ${q}`);
  const snap = followupSnapshot(parent);
  if (evidence) {
    const { snapshot, omittedContext } = evidence.source;
    if (snapshot === "omitted") err(`note: the saved snapshot of ${parent.runId} is omitted (no room)`);
    if (omittedContext.length) err(`note: prior context left out to fit: ${omittedContext.join(", ")}`);
  } else if (snapshotDisclosed(parent) && (snap.state === "clipped" || snap.state === "omitted")) {
    err(`note: the saved file snapshot of ${parent.runId} is ${snap.state === "clipped" ? `clipped to fit (${snap.kept} of ${snap.total} chars)` : "omitted (no room after the prior verdict)"}`);
  }
  // Inherit parent mode unless --mode overrides; reuse the normal run path.
  if (evidence) return runCommand({ ...args, members, command: "run", files: [], evidence: [], mode: "decide" }, deps, "decide", artifact, parent.runId, evidence);
  return runCommand({ ...args, members, command: "run", files: [] }, deps, parent.mode, artifact, parent.runId);
}

/** `council doctor`: each selected member's availability. Local members report the same readiness lines as a run's
 *  preflight (no generation); the workspace policy decides which members are checked and on which path. */
export async function doctorCommand(args: Args, deps: RunDeps): Promise<number> {
  const ids = args.doctorAll ? ALL_MEMBERS : args.members;
  const unknown = ids.filter((id) => !ALL_MEMBERS.includes(id));
  if (unknown.length) { deps.err(`unknown member ${unknown.map((u) => JSON.stringify(u)).join(", ")}; available: ${ALL_MEMBERS.join(", ")}`); return 2; }
  const state = await resolveWorkspacePolicy(deps);
  if ("error" in state) { deps.err(state.error); return 2; }
  let members = ids;
  let localEndpoint: OllamaEndpoint | undefined;
  let dropped: string[] = [];
  if (state.policy) {
    const applied = applyWorkspacePolicy(state.policy, { members, chairman: args.chairman, noSave: false });
    if ("error" in applied) { deps.err(applied.error); return 2; }
    ({ members, localEndpoint, dropped } = applied);
  }
  if (!localEndpoint) { const bad = ordinaryHostError(members); if (bad) { deps.err(bad); return 2; } }
  for (const id of dropped) deps.out(`- ${id} excluded by workspace policy (local-only)`);
  const results = await checkMembers([...new Set(members)], deps, new AbortController().signal, localEndpoint);
  for (const r of results) {
    deps.out(r.check ? `${r.ok ? "✓" : "✗"} ${localCheckLine(r.check)}` : r.ok ? `✓ ${r.memberId} ${r.version ?? ""}` : `✗ ${r.memberId} — ${r.error}`);
  }
  return results.every((r) => r.ok) ? 0 : 1;
}
