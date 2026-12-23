import { userInfo } from "node:os";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import {
  ALL_MEMBERS, buildRoster, buildRunRecord, NO_CALL_NOTE, Coverage, coverageOf, CANCELLED_ERROR, CouncilMember, CouncilMode, DEFAULTS, defaultChairReserveSec, doctor,
  DoctorResult, Effort, EFFORTS, makeRunId, MAX_ACTIVE_RUNS, MAX_ARTIFACT_CHARS, MAX_QUESTION_CHARS, MAX_ROUNDS, MAX_DEADLINE_SEC, MIN_DEADLINE_SEC,
  MemberError, MODE_DEFAULT_EFFORT, runCouncil, runOutcome, saveRun, SkippedMember, skippedLine, failureLine, stageFailures,
  summarizeUsage, Transcript, usableAnswerIds, anyPolicy, readPolicy, PolicyError, UNRANKED_NOTE, checkLocalReadiness, checkOrdinaryMembers, isLocalId, localCheckLine, MemberCheck, CouncilEvent, classifyFindingsResult, findingsBodyLines, validateRunId, RunRecord,
} from "@council/engine";
import { GitDiffError, PROBE_TIMEOUT_MS, validateIncludedPaths, isInsideGitWorktree, isInsideGitWorktreeAsync, ProbeOptions, strictWorkspaceOf, strictWorkspaceOfAsync, WorkspaceError } from "./git-diff.js";
import { checkMembers } from "./preflight.js";
import { applyWorkspacePolicy, RunDeps } from "./run.js";
import { limitReviewResult, MAX_RESULT_BYTES, SaveStatus } from "./review-result.js";
import { Blocker, FINGERPRINT_RE, prepareReviewPlan } from "./review-plan.js";
import { executeRecheck, isOpError, prepareRecheck, recheckChildRecord, recheckRowLine } from "./recheck-op.js";

/** What the server needs from the outside world; tests inject a mock roster. */
export interface McpDeps {
  roster(ids: string[], effort: Effort, cwd?: string): CouncilMember[];
  doctor(ids: string[], signal: AbortSignal): Promise<DoctorResult[]>;
  /** Local-member readiness without generating (absent: local members get the version probe only). */
  readiness?: RunDeps["readiness"];
  /** Test-only: overrides the quick answer cutoff (ms). */
  quickAnswerCutoffMs?: number;
  /** Account home holding workspace policies (absent: the OS account's home). */
  policyHome?: string;
  /** Test-only: the launch binding (what `--worktree` computes). review_diff is registered only when set. */
  worktree?: WorktreeBinding;
  /** Test-only: overrides the quick deadline (ms) of ask_council and review_diff. */
  quickDeadlineMs?: number;
  /** Test-only: overrides the timeout (ms) of review_diff's per-call git probes. */
  probeTimeoutMs?: number;
  /** Test-only: local-only runs talk to a stubbed loopback Ollama. */
  localOllama?: RunDeps["localOllama"];
  /** Test-only: overrides recheck_diff's 120 s deadline (ms). */
  recheckDeadlineMs?: number;
  /** Test-only: replaces the engine's saveRun for recheck_diff's child record. */
  saveRun?: (rec: RunRecord) => Promise<unknown>;
  save(t: Transcript, meta: { mode: CouncilMode; effort: Effort; members: string[]; artifact?: string; deadlineSec?: number; skippedMembers?: SkippedMember[] }): Promise<void>;
}

const realDeps: McpDeps = {
  roster: buildRoster,
  doctor: (ids, signal) => doctor(ids, { signal }),
  readiness: (ids, opts) => checkLocalReadiness(ids, opts),
  save: async (t, meta) => {
    if (t.verdict === null && t.error === CANCELLED_ERROR) return;
    try {
      await saveRun(buildRunRecord(t, { timestamp: new Date().toISOString(), ...meta }));
    } catch (e) {
      console.error(`council mcp: could not save run: ${(e as Error).message}`); // stderr: stdout is the protocol
    }
  },
};

const QUICK_DEADLINE_SEC = 120;

/** Generous for any roster id; keeps a long-lived server from parsing huge strings. */
const MAX_MEMBER_ID_CHARS = 64;

const fail = (text: string, structuredContent?: Record<string, unknown>) => ({
  isError: true, content: [{ type: "text" as const, text }], ...(structuredContent ? { structuredContent } : {}),
});

const membersSchema = z.array(z.string().max(MAX_MEMBER_ID_CHARS)).max(ALL_MEMBERS.length).optional()
  .describe(`Member ids, ≥1. Default: ${DEFAULTS.members.join(", ")}. Valid: ${ALL_MEMBERS.join(", ")}.`);

/** Request-order dedupe plus the unknown-id / floor checks shared by both tools. */
function resolveMembers(requested: string[] | undefined): { ids: string[] } | { error: string } {
  const ids = [...new Set(requested ?? DEFAULTS.members)];
  const unknown = ids.find((id) => !ALL_MEMBERS.includes(id));
  if (unknown !== undefined) return { error: `unknown member "${unknown}"; valid: ${ALL_MEMBERS.join(", ")}` };
  if (ids.length < 1) return { error: "select at least 1 member" };
  return { ids };
}

/** The progress line for a council event, if it has one (shared by both tools). */
function progressMessage(e: CouncilEvent): string | undefined {
  if (e.type === "stage_start") return `${e.stage}${e.round ? ` round ${e.round}` : ""} stage`;
  if (e.type === "member_answer") return `${e.memberId} finished ${e.stage}`;
  if (e.type === "member_error") return `${e.memberId} ${e.kind} in ${e.stage}`;
  if (e.type === "rankings" && e.fallback) return UNRANKED_NOTE;
  return undefined;
}

export interface WorktreeBinding { launchPath: string; root: string }

/** Resolve `--worktree <dir>` against the launch cwd and bind it to its Git top level. Throws when it is no worktree. */
export function bindWorktree(dir: string, cwd: string, timeoutMs = 10_000): WorktreeBinding {
  const launchPath = resolve(cwd, dir);
  if (!isInsideGitWorktree(launchPath, timeoutMs)) throw new Error("not inside a Git worktree");
  return { launchPath, root: strictWorkspaceOf(launchPath, timeoutMs) };
}

/** Re-check the binding (a retargeted symlink or a removed worktree must not slip through). Throws when it moved. */
export async function revalidate(b: WorktreeBinding, opts: ProbeOptions = {}): Promise<void> {
  if (!(await isInsideGitWorktreeAsync(b.launchPath, opts))) throw new WorkspaceError("not inside a Git worktree");
  const now = await strictWorkspaceOfAsync(b.launchPath, opts);
  if (now !== b.root) throw new WorkspaceError(now === null ? "not inside a Git worktree" : `now resolves to ${now}`);
}

const CTRL = /[\u0000-\u001f\u007f]/;
const MAX_REF_CHARS = 256;
const MAX_PATHS = 32;
const MAX_PATH_CHARS = 1024;
const MAX_OMITTED_NAMES = 20;

/** `review_diff`'s coverage object from the shared helper: per-file finding counts (null when findings are unavailable) and omitted names. */
export function mcpCoverage(cov: Coverage) {
  if (cov.status === "unknown") {
    return { status: "unknown" as const, files: null, omitted: { names: cov.untracked.slice(0, MAX_OMITTED_NAMES).map((path) => ({ path, reason: "untracked" as const })), total: null } };
  }
  const omitted = [
    ...cov.binary.map((path) => ({ path, reason: "binary" as const })),
    ...cov.untracked.map((path) => ({ path, reason: "untracked" as const })),
  ];
  return {
    status: "known" as const, files: cov.files.map((f) => ({ path: f.path, findings: f.findings })),
    omitted: { names: omitted.slice(0, MAX_OMITTED_NAMES), total: omitted.length },
  };
}

/** Semantic input checks the schema can't express; returns a message, or undefined when fine. */
function reviewInputError(a: { selector?: string; base?: string; paths?: string[]; contextFiles?: string[]; includeUntracked?: boolean; preview?: boolean; requireFingerprint?: string; includePreviewText?: boolean }): string | undefined {
  if ((a.selector === "base") !== (a.base !== undefined)) return 'base is required with selector "base" and allowed only there';
  if (a.base !== undefined && (!a.base || a.base.startsWith("-") || CTRL.test(a.base))) return "invalid base ref";
  for (const p of [...(a.paths ?? []), ...(a.contextFiles ?? [])]) {
    if (!p || p.startsWith("/") || /^[A-Za-z]:/.test(p) || CTRL.test(p) || p.split(/[\\/]/).includes("..")) return `invalid path ${JSON.stringify(p)}`;
  }
  if (a.includeUntracked) {
    if ((a.selector ?? "worktree") !== "worktree") return 'includeUntracked needs selector "worktree"';
    if (!a.paths?.length) return "includeUntracked needs paths (the named untracked files)";
    try { validateIncludedPaths(a.paths); } catch (e) { if (e instanceof GitDiffError) return e.message; throw e; }
  }
  if (a.preview && a.requireFingerprint !== undefined) return "preview cannot be combined with requireFingerprint (preview first, then run with the hash)";
  if (a.includePreviewText && !a.preview) return "includePreviewText needs preview: true";
  return undefined;
}

const ASK_POLICY_MESSAGE = "ask_council cannot verify workspace identity. Use the CLI from your workspace.";
const refuseAsk = (code: string, message: string, extra: Record<string, unknown> = {}, more: string[] = []) =>
  fail([`${code}: ${message}`, ...more].join("\n"), { code, message, ...extra });

const reviewInputSchema = z.strictObject({
  selector: z.enum(["worktree", "staged", "base"]).optional(),
  base: z.string().max(MAX_REF_CHARS).optional().describe('Base ref; only with selector "base".'),
  paths: z.array(z.string().max(MAX_PATH_CHARS)).max(MAX_PATHS).optional().describe("Literal root-relative files to limit the diff to."),
  mode: z.enum(["review", "critique"]).optional(),
  members: membersSchema,
  quick: z.boolean().optional().describe(`Single pass: answers + one chairman call, no ranking/debate, ${QUICK_DEADLINE_SEC}s deadline unless \`deadline\` is set.`),
  rounds: z.union([z.literal("auto"), z.number().int().min(0).max(MAX_ROUNDS)]).optional().describe('Debate rounds 0..5 or "auto" (default; debates once only on disagreement). With three or more usable members, 0 still ranks and skips debate.'),
  deadline: z.number().int().min(MIN_DEADLINE_SEC).max(MAX_DEADLINE_SEC).optional().describe(`Wall-clock limit in seconds (${MIN_DEADLINE_SEC}..${MAX_DEADLINE_SEC}) for any shape; quick defaults to ${QUICK_DEADLINE_SEC}, full has none.`),
  noSave: z.boolean().optional().describe("Do not write this run to council's own history."),
  includeUntracked: z.boolean().optional().describe("Also review the named untracked files in `paths` as new-file additions (never staged)."),
  contextFiles: z.array(z.string().max(MAX_PATH_CHARS)).max(MAX_PATHS).optional().describe("Literal root-relative working-tree files attached after the patch as reference material, in order."),
  question: z.string().max(MAX_QUESTION_CHARS).optional().describe("Optional steering note for the reviewers."),
  preview: z.boolean().optional().describe("Prepare the plan and return it (with a fingerprint) without calling any model or saving."),
  requireFingerprint: z.string().regex(FINGERPRINT_RE, "sha256:<64 lowercase hex>").optional().describe("Run only if the prepared plan has this fingerprint (from a preview); otherwise FINGERPRINT_MISMATCH."),
  includePreviewText: z.boolean().optional().describe("With preview: also return the exact opening prompt text."),
});
/** Lists reviewInputSchema unchanged but lets every value through, so the handler can refuse bad input with code INVALID_INPUT
 *  (the SDK's own rejection carries no structuredContent). */
const advertisedReviewSchema = {
  "~standard": { ...reviewInputSchema["~standard"], validate: (value: unknown) => ({ value }) },
} as unknown as z.ZodType<unknown>;

const recheckInputSchema = z.strictObject({
  runId: z.string().max(128).refine((id) => validateRunId(id), "invalid run id").describe("A saved review_diff run (its runId)."),
  findings: z.union([z.literal("all"), z.array(z.number().int().min(1)).min(1).max(128)]).describe('"all", or finding ids (the numbers review_diff returned).'),
  member: z.string().max(MAX_MEMBER_ID_CHARS).optional().describe("Member that judges; default: the parent's chair or reviewer."),
  noSave: z.boolean().optional().describe("Do not write the recheck to council's own history."),
});
const advertisedRecheckSchema = {
  "~standard": { ...recheckInputSchema["~standard"], validate: (value: unknown) => ({ value }) },
} as unknown as z.ZodType<unknown>;
const RECHECK_DEADLINE_MS = 120_000;
const previewInputSchema = z.object({ members: membersSchema });
const advertisedPreviewSchema = {
  "~standard": { ...previewInputSchema["~standard"], validate: (value: unknown) => ({ value }) },
} as unknown as z.ZodType<unknown>;

export function buildMcpServer(deps: McpDeps = realDeps): McpServer {
  const server = new McpServer({ name: "llm-council", version: "0.1.0" });
  // Each run spends paid quota; the spawn cap limits processes, not how many runs pile up.
  const slots = { active: 0 };
  server.registerTool(
    "ask_council",
    {
      title: "Ask the LLM council",
      description:
        "Ask several models (claude, codex, gemini, local ollama models) the same question; they answer, " +
        "rank each other's answers anonymously, optionally debate, and a chairman writes one verdict. " +
        "Slow (minutes) and spends the user's CLI subscriptions. Returns the verdict plus per-member usage. " +
        "Modes: ask (default), decide (pick an option), critique / review (need `artifact`).",
      inputSchema: z.object({
        question: z.string().max(MAX_QUESTION_CHARS).describe("The question or steering note."),
        mode: z.enum(["ask", "critique", "review", "decide"]).optional(),
        artifact: z.string().max(MAX_ARTIFACT_CHARS).optional().describe("Material to critique/review/decide on (text, ≤24k chars)."),
        members: membersSchema,
        effort: z.enum(EFFORTS).optional().describe("Reasoning effort; default depends on mode."),
        rounds: z.union([z.literal("auto"), z.number().int().min(0).max(MAX_ROUNDS)]).optional().describe('Debate rounds or "auto" (default; debates once only on disagreement).'),
        chairman: z.string().max(MAX_MEMBER_ID_CHARS).optional().describe('Chairman member id, or "voted" (top-ranked member). Default: claude.'),
        quick: z.boolean().optional().describe(`Single pass: answers + one chairman call, no ranking/debate, ${QUICK_DEADLINE_SEC}s deadline.`),
        noSave: z.boolean().optional().describe("Do not write this run to council's own history (~/.council/runs). Does not affect what each provider retains."),
      }),
    },
    async (args, ctx) => {
      // A server cannot prove a workspace, so any policy on the account refuses every run.
      if (await anyPolicy(deps.policyHome ?? userInfo().homedir)) return refuseAsk("POLICY_REFUSED", ASK_POLICY_MESSAGE);
      const mode: CouncilMode = args.mode ?? "ask";
      const artifact = args.artifact?.trim() ? args.artifact : undefined;
      if ((mode === "critique" || mode === "review") && !artifact) return fail(`${mode} mode requires an artifact`);
      if (!args.question.trim() && !artifact) return fail("question or artifact required");
      const resolved = resolveMembers(args.members);
      if ("error" in resolved) return fail(resolved.error);
      const { ids } = resolved;
      if (args.chairman && args.chairman !== "voted" && !ALL_MEMBERS.includes(args.chairman)) return fail(`unknown chairman "${args.chairman}"`);
      const effort = args.effort ?? (args.quick ? "low" : MODE_DEFAULT_EFFORT[mode]);
      if (slots.active >= MAX_ACTIVE_RUNS) return fail(`council busy: ${MAX_ACTIVE_RUNS} runs already active, try again shortly`);
      slots.active++;
      // Quick runs get a wall-clock budget, aborting through the request's own signal path.
      const deadline = new AbortController();
      let deadlineHit = false;
      const startedAt = Date.now();
      const timer = args.quick ? setTimeout(() => {
        if (ctx.mcpReq.signal.aborted) return; // the client cancelled first: not a deadline, not saved
        deadlineHit = true;
        deadline.abort();
      }, deps.quickDeadlineMs ?? QUICK_DEADLINE_SEC * 1000) : undefined;
      timer?.unref();
      const signal = args.quick ? AbortSignal.any([ctx.mcpReq.signal, deadline.signal]) : ctx.mcpReq.signal;
      try {
        // A cancel or the deadline wins over whatever the probes report; nothing is rostered or saved after either.
        const interrupted = () => ctx.mcpReq.signal.aborted ? refuseAsk("CANCELLED", "cancelled")
          : deadlineHit ? refuseAsk("DEADLINE_EXCEEDED", `deadline reached after ${QUICK_DEADLINE_SEC}s`)
          : signal.aborted ? refuseAsk("CANCELLED", "cancelled") : undefined;
        const early = interrupted();
        if (early) return early;
        let checked;
        try { checked = await checkOrdinaryMembers(ids, deps, signal); }
        catch (e) {
          const r = interrupted();
          if (r) return r;
          console.error(`council mcp: readiness check failed: ${(e as Error).message}`); // stderr: stdout is the protocol
          return refuseAsk("PREFLIGHT_FAILED", "Could not check council member readiness.");
        }
        const late = interrupted();
        if (late || checked.status === "aborted") return late ?? refuseAsk("CANCELLED", "cancelled");
        if (checked.status === "config_invalid") return refuseAsk("CONFIG_INVALID", checked.message);
        const { usableMembers: usable, skippedMembers } = checked;
        if (usable.length < 1) {
          return refuseAsk("NO_USABLE_MEMBERS", "No usable council members.", { outcome: "failed", skippedMembers, stageFailures: [] }, skippedMembers.map(skippedLine));
        }

        const progressToken = ctx.mcpReq._meta?.progressToken;
        let step = 0;
        const progress = (message: string) => {
          if (progressToken === undefined) return;
          void ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress: ++step, message } }).catch(() => {});
        };

        const answerCutoffMs = args.quick
          ? deps.quickAnswerCutoffMs ?? Math.max(0, (QUICK_DEADLINE_SEC - defaultChairReserveSec(QUICK_DEADLINE_SEC)) * 1000 - (Date.now() - startedAt))
          : undefined;
        let transcript: Transcript | undefined;
        const lastChance = interrupted();
        if (lastChance) return lastChance;
        for await (const e of runCouncil({
          question: args.question, mode, artifact, members: deps.roster(usable, effort),
          rounds: args.rounds ?? DEFAULTS.rounds,
          chairman: args.chairman === "voted" ? { mode: "voted" } : args.chairman ? { mode: "fixed", id: args.chairman } : DEFAULTS.chairman,
          timeoutMs: DEFAULTS.timeoutMs, runId: makeRunId(), signal,
          ...(args.quick ? { quick: true } : {}), ...(answerCutoffMs !== undefined ? { answerCutoffMs } : {}), singleAnswer: "return",
        })) {
          const m = progressMessage(e);
          if (m) progress(m);
          if (e.type === "done") transcript = e.transcript;
        }
        let t = transcript!;
        if (deadlineHit && t.error === CANCELLED_ERROR) {
          t = { ...t, error: `deadline reached after ${QUICK_DEADLINE_SEC}s`, outcome: usableAnswerIds(t).length > 0 ? "no_verdict" : "failed" };
        }
        if (!args.noSave && !ctx.mcpReq.signal.aborted) { // a client cancel never saves, even after the deadline rewrite
          await deps.save(t, { mode, effort, members: usable, artifact, skippedMembers, ...(args.quick ? { deadlineSec: QUICK_DEADLINE_SEC } : {}) });
        }

        const failures = stageFailures(t);
        const outcome = runOutcome(t);
        const diagnostics = { outcome, skippedMembers, stageFailures: failures };
        const warnings = [...(t.rankingFallback ? [UNRANKED_NOTE] : []), ...skippedMembers.map(skippedLine), ...failures.map(failureLine)];
        const warningText = warnings.length ? `\n\n${warnings.join("\n")}` : "";
        const usage = summarizeUsage(t);
        const usageText = usage.length ? `\n\n── usage ──\n${usage.join("\n")}` : "";
        const shared = {
          runId: t.runId,
          failedMembers: Object.entries(t.states).filter(([, s]) => s === "failed").map(([id]) => id),
          ...(t.cutoffMembers ? { cutoffMembers: t.cutoffMembers } : {}),
          ...(t.rankingFallback ? { rankingFallback: t.rankingFallback } : {}),
          ...(t.chairInputMemberIds ? { chairInputMemberIds: t.chairInputMemberIds } : {}),
          usage: t.usage ?? [],
          stageTimings: t.stageTimings ?? [],
          ...diagnostics,
        };
        if (outcome === "single_member_answer" && t.singleMemberAnswer) {
          return {
            content: [{ type: "text" as const, text: `Single-member answer (${t.singleMemberAnswer.memberId})\n\n${t.singleMemberAnswer.text}${warningText}${usageText}` }],
            structuredContent: { ...shared, verdict: null, singleMemberAnswer: t.singleMemberAnswer, leaderboard: [] },
          };
        }
        if (!t.verdict) {
          const answers = outcome === "no_verdict" ? Object.entries(t.answers).map(([id, a]) => `\n\n[${id}]\n${a}`).join("") : "";
          const head = outcome === "no_verdict" ? "no verdict" : "council failed";
          return fail(`${head}: ${t.error ?? "no verdict"}${answers}${warningText}${usageText}`, shared);
        }
        return {
          content: [{ type: "text" as const, text: t.verdict + warningText + usageText }],
          structuredContent: {
            ...shared,
            chairman: t.chairmanId,
            verdict: t.verdict,
            ...(t.verdictSections ? { verdictSections: t.verdictSections } : {}),
            ...(t.findings ? { findings: t.findings } : {}),
            leaderboard: t.leaderboard,
          },
        };
      } finally {
        clearTimeout(timer);
        slots.active--;
      }
    },
  );
  server.registerTool(
    "preview_council",
    {
      title: "Preview which council members would run",
      description:
        "Reports which member CLIs are reachable (they answer `--version`) without calling any model, saving anything or " +
        "spending quota. Availability does not mean auth or the model works. Zero available is a normal result.",
      inputSchema: advertisedPreviewSchema,
    },
    async (raw, ctx) => {
      const signal = ctx.mcpReq.signal;
      const home = deps.policyHome ?? userInfo().homedir;
      const bound = deps.worktree;
      // The account gate is about ask_council, so it is reported on every result and error, bound or not.
      const blocked = await anyPolicy(home);
      const gate = {
        targetTool: bound ? "review_diff" : "ask_council", askCouncilBlocked: blocked,
        ...(blocked ? { askCouncilBlock: { code: "POLICY_REFUSED", message: ASK_POLICY_MESSAGE } } : {}),
      };
      const refuse = (code: string, message: string) => fail(`${code}: ${message}`, { code, message, ...gate });
      const parsed = previewInputSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        const i = parsed.error.issues[0];
        return refuse("INVALID_INPUT", `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
      }
      const resolved = resolveMembers(parsed.data.members);
      if ("error" in resolved) return refuse("INVALID_INPUT", resolved.error);
      let members = resolved.ids;
      let privateEndpoint;
      let policyInfo;
      if (bound) {
        // Same revalidation and policy lookup as review_diff, so the preview reports what a review would do.
        const probe = { signal, timeoutMs: deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS };
        let policy;
        try { await revalidate(bound, probe); }
        catch (e) {
          if (!(e instanceof WorkspaceError)) throw e;
          return refuse("WORKTREE_UNAVAILABLE", `the bound worktree is unavailable (${e.message})`);
        }
        try {
          if ((await strictWorkspaceOfAsync(bound.root, probe)) !== bound.root) return refuse("WORKTREE_UNAVAILABLE", "the bound worktree is unavailable");
          policy = await readPolicy(home, bound.root);
        } catch (e) {
          if (!(e instanceof WorkspaceError || e instanceof PolicyError)) throw e;
          return refuse("POLICY_UNVERIFIABLE", `Cannot verify workspace policy (${e.message})`);
        }
        if (policy) {
          const applied = applyWorkspacePolicy(policy, { members, chairman: DEFAULTS.chairman, noSave: false });
          if ("error" in applied) return refuse("POLICY_REFUSED", applied.error);
          members = applied.members;
          privateEndpoint = applied.localEndpoint;
          policyInfo = { localOnly: policy.localOnly, noSave: applied.noSave, dropped: applied.dropped };
        }
      }
      let results: MemberCheck[];
      try {
        if (privateEndpoint) results = await checkMembers(members, deps, signal, privateEndpoint);
        else {
          const r = await checkOrdinaryMembers(members, deps, signal);
          if (r.status === "config_invalid") return refuse("CONFIG_INVALID", r.message);
          if (r.status === "aborted") return refuse("CANCELLED", "cancelled");
          results = r.checks;
        }
      } catch (e) {
        if (signal.aborted) return refuse("CANCELLED", "cancelled");
        console.error(`council mcp: readiness check failed: ${(e as Error).message}`); // stderr: stdout is the protocol
        return refuse("PREFLIGHT_FAILED", "Could not check council member readiness.");
      }
      const localChecks = results.flatMap((r) => (r.check ? [r.check] : []));
      // One private failure (cloud on, a pin missing) means no local run is possible.
      const usableMembers = privateEndpoint && results.some((r) => !r.ok) ? [] : results.filter((r) => r.ok).map((r) => r.memberId);
      const skippedMembers: SkippedMember[] = results.filter((r) => !r.ok).map((r) => ({ memberId: r.memberId, reason: r.error ?? "unavailable" }));
      const askLine = "ask_council is disabled: this account has a workspace policy. Use the CLI from the workspace.";
      return {
        content: [{ type: "text" as const, text: [
          `Readiness for ${gate.targetTool}${!bound && blocked ? " (policy-blocked)" : ""}`,
          `Available: ${usableMembers.join(", ") || "none"}`, ...skippedMembers.map(skippedLine), ...localChecks.map(localCheckLine),
          ...(members.some((id) => !isLocalId(id)) ? ["Hosted availability is a CLI version check."] : []),
          ...(blocked ? [askLine] : []),
        ].join("\n") }],
        structuredContent: {
          requestedMembers: resolved.ids, usableMembers, skippedMembers, localChecks, ...gate, ...(policyInfo ? { policy: policyInfo } : {}),
        },
      };
    },
  );
  const binding = deps.worktree;
  if (binding) {
    server.registerTool(
      "review_diff",
      {
        title: "Review a diff of the bound worktree",
        description:
          "Reviews the Git diff of the worktree this server was launched with (--worktree): the council reviews it and returns " +
          "findings grounded in the patch. Slow (minutes) and spends the user's CLI subscriptions. The worktree's workspace " +
          "policy applies. selector: worktree (default; staged + unstaged tracked changes vs HEAD), staged, or base (needs `base`).",
        inputSchema: advertisedReviewSchema,
      },
      async (raw, ctx) => {
        const refuse = (code: string, message: string, extra: Record<string, unknown> = {}) =>
          fail(`${code}: ${message}`, { code, message, ...extra });
        const parsed = reviewInputSchema.safeParse(raw ?? {});
        if (!parsed.success) {
          const i = parsed.error.issues[0];
          return refuse("INVALID_INPUT", `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
        }
        const args = parsed.data;
        const selector = args.selector ?? "worktree";
        const bad = reviewInputError(args);
        if (bad) return refuse("INVALID_INPUT", bad);
        const resolved = resolveMembers(args.members);
        if ("error" in resolved) return refuse("INVALID_INPUT", resolved.error);
        if (slots.active >= MAX_ACTIVE_RUNS) return refuse("BUSY", `council busy: ${MAX_ACTIVE_RUNS} runs already active, try again shortly`);
        slots.active++;
        const deadline = new AbortController();
        let deadlineHit = false;
        const startedAt = Date.now();
        // One wall timer for every shape: an explicit `deadline`, else quick's default (a test may shorten that one).
        const deadlineSec = args.deadline ?? (args.quick ? QUICK_DEADLINE_SEC : null);
        const deadlineMs = args.deadline !== undefined ? args.deadline * 1000 : deps.quickDeadlineMs ?? QUICK_DEADLINE_SEC * 1000;
        const expireDeadline = () => {
          if (ctx.mcpReq.signal.aborted || deadline.signal.aborted) return;
          deadlineHit = true;
          deadline.abort();
        };
        // Monotonic expiry, checked at every dispatch: a timer delayed by a busy event loop must not let a call through.
        const expiresAt = performance.now() + deadlineMs;
        const checkExpiry = () => { if (deadlineSec !== null && performance.now() >= expiresAt) expireDeadline(); };
        const timer = deadlineSec !== null ? setTimeout(expireDeadline, deadlineMs) : undefined;
        timer?.unref();
        const signal = timer ? AbortSignal.any([ctx.mcpReq.signal, deadline.signal]) : ctx.mcpReq.signal;
        try {
          const { root } = binding;
          const probe = { signal, timeoutMs: deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS };
          // A cancel or the deadline wins over whatever error the killed probe reports.
          const interrupted = () => ctx.mcpReq.signal.aborted ? refuse("FAILED", "cancelled")
            : deadlineHit ? refuse("FAILED", `deadline reached after ${deadlineSec}s`) : undefined;
          // Every review_diff result, run or preview, stays within MAX_RESULT_BYTES.
          const capped = <R extends object>(result: R, what: string, tail = "", extra: Record<string, unknown> = {}) =>
            Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES ? refuse("RESULT_TOO_LARGE", `${what} ${MAX_RESULT_BYTES} bytes${tail}`, extra) : result;
          const refuseBlocker = (b: Blocker, skipped: SkippedMember[]) => {
            if (b.code === "DEADLINE") return interrupted() ?? refuse("FAILED", b.message);
            if (b.code === "NO_USABLE_MEMBERS") {
              return refuse("FAILED", ["Council failed: no working member CLIs", ...skipped.map(skippedLine)].join("\n"), { outcome: "failed", skippedMembers: skipped, stageFailures: [] });
            }
            return refuse(b.code, b.message);
          };
          try { await revalidate(binding, probe); }
          catch (e) {
            const r = interrupted();
            if (r) return r;
            if (!(e instanceof WorkspaceError)) throw e;
            return refuse("WORKTREE_UNAVAILABLE", `the bound worktree is unavailable (${e.message})`);
          }
          let policy;
          try {
            // null (a discovery miss: .git gone since revalidation) is no match either
            if ((await strictWorkspaceOfAsync(root, probe)) !== root) return refuse("WORKTREE_UNAVAILABLE", "the bound worktree is unavailable");
            policy = await readPolicy(deps.policyHome ?? userInfo().homedir, root);
          } catch (e) {
            const r = interrupted();
            if (r) return r;
            if (!(e instanceof WorkspaceError || e instanceof PolicyError)) throw e;
            return refuse("POLICY_UNVERIFIABLE", `Cannot verify workspace policy (${e.message})`);
          }
          if (signal.aborted) return interrupted() ?? refuse("FAILED", "cancelled");
          let members = resolved.ids;
          let chairman = DEFAULTS.chairman;
          let noSave = !!args.noSave;
          let localEndpoint;
          let dropped: string[] = [];
          let policyError: string | undefined;
          if (policy) {
            const applied = applyWorkspacePolicy(policy, { members, chairman, noSave });
            if ("error" in applied) { if (!args.preview) return refuse("POLICY_REFUSED", applied.error); policyError = applied.error; }
            else ({ members, chairman, noSave, localEndpoint, dropped } = applied);
          }
          const mode: CouncilMode = args.mode ?? "review";
          let plan;
          try {
            plan = await prepareReviewPlan({
              policyError, mode, selector, base: args.base, paths: args.paths ?? [], ...(args.includeUntracked ? { includeUntracked: true } : {}), contextFiles: args.contextFiles ?? [], contextCwd: root, contextFlag: "contextFiles",
              scopeHint: "scope it with the paths argument (literal root-relative files)", question: args.question ?? "",
              requestedMembers: resolved.ids, members, policyDropped: dropped, localEndpoint, policy: policy ? { localOnly: policy.localOnly } : null,
              chairman, quick: !!args.quick, rounds: args.rounds ?? DEFAULTS.rounds, deadlineSec, noSave, workspace: root,
              includePreviewText: args.includePreviewText, signal, deadlineHit: () => deadlineHit,
            }, deps);
          } catch (e) {
            if (signal.aborted) return interrupted() ?? refuse("FAILED", "cancelled");
            throw e;
          }
          if (args.preview) {
            if (ctx.mcpReq.signal.aborted) return refuse("FAILED", "cancelled");
            const pv = plan.preview;
            return capped({
              content: [{ type: "text" as const, text: plan.status === "ready" ? `Preview ready. fingerprint: ${plan.fingerprint}` : `Preview blocked: ${plan.blockers.map((b) => `${b.code}: ${b.message}`).join("; ")}` }],
              structuredContent: pv as unknown as Record<string, unknown>,
            }, "the preview exceeds");
          }
          if (plan.status === "blocked") return refuseBlocker(plan.blockers[0], plan.preview.members.skipped);
          if (args.requireFingerprint !== undefined && args.requireFingerprint !== plan.fingerprint) {
            return refuse("FINGERPRINT_MISMATCH", "the prepared plan differs from the previewed one; run a new preview", { expected: args.requireFingerprint, actual: plan.fingerprint });
          }
          const { usable, skippedMembers, solo, effort, artifact, artifactSource, findingsPatch } = plan;
          const progressToken = ctx.mcpReq._meta?.progressToken;
          let step = 0;
          const progress = (message: string) => {
            if (progressToken === undefined) return;
            void ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress: ++step, message } }).catch(() => {});
          };
          const answerCutoffMs = args.quick && !solo
            ? deps.quickAnswerCutoffMs ?? Math.max(0, (deadlineSec! - plan.chairReserveSec!) * 1000 - (Date.now() - startedAt))
            : undefined;
          // A deadline that fired while the plan was being finished dispatches nothing and saves nothing.
          checkExpiry();
          if (signal.aborted) return interrupted() ?? refuse("FAILED", "cancelled");
          let transcript: Transcript | undefined;
          for await (const e of runCouncil({
            question: plan.question, mode, artifact, artifactKind: "git-diff", findingsPatch,
            // Each member call checks the expiry first; once past it nothing is dispatched and the call ends cancelled.
            members: plan.roster.map((m) => ({ ...m, ask: (p, sig, o) => {
              checkExpiry();
              return signal.aborted ? (async function* () { throw new MemberError(m.id, "cancelled", "cancelled"); })() : m.ask(p, sig, o);
            } })),
            rounds: plan.rounds, chairman, timeoutMs: DEFAULTS.timeoutMs, runId: makeRunId(), signal,
            ...(args.quick ? { quick: true } : {}), ...(answerCutoffMs !== undefined ? { answerCutoffMs } : {}),
            singleAnswer: "return", ...(solo ? { soloReview: true as const } : {}), ...(plan.contextFiles ? { contextFiles: true as const } : {}),
          })) {
            const m = progressMessage(e);
            if (m) progress(m);
            if (e.type === "done") transcript = e.transcript;
          }
          let t = transcript!;
          if (deadlineHit && t.error === CANCELLED_ERROR) {
            t = { ...t, error: `deadline reached after ${deadlineSec}s`, outcome: usableAnswerIds(t).length > 0 ? "no_verdict" : "failed" };
          }

          const warnings: string[] = [];
          let saveStatus: SaveStatus = "no_save";
          // A client cancel skips the save even after the deadline fired (the deadline has its own controller).
          const rec = buildRunRecord(t, {
            timestamp: new Date().toISOString(), mode, effort, members: usable, artifact, artifactSource,
            workspace: root, skippedMembers, ...(deadlineSec !== null ? { deadlineSec } : {}),
          });
          if (ctx.mcpReq.signal.aborted || (t.verdict === null && t.error === CANCELLED_ERROR)) saveStatus = "cancelled";
          else if (!noSave) {
            try {
              await saveRun(rec);
              saveStatus = "saved";
            } catch (e) { saveStatus = "save_failed"; warnings.push(`could not save run: ${(e as Error).message}`); }
          }
          const saved = saveStatus === "saved";

          const failures = stageFailures(t);
          const outcome = runOutcome(t);
          const fr = t.findings;
          const items = fr?.items ?? [];
          const findingsStatus = !fr ? "unavailable" : fr.parseError ? "parse_error" : "parsed";
          warnings.unshift(
            ...(t.rankingFallback ? [UNRANKED_NOTE] : []),
            ...(policy ? [`Workspace policy active${dropped.length ? `: ${dropped.join(", ")} left out (not local)` : ""}`] : []),
            ...skippedMembers.map(skippedLine), ...failures.map(failureLine),
          );
          const structured: Record<string, unknown> = {
            outcome, runId: t.runId, saved, verdict: t.verdict, chairmanId: t.chairmanId,
            ...(t.soloReview ? { soloReview: t.soloReview } : {}),
            ...(t.singleMemberAnswer ? { singleMemberAnswer: t.singleMemberAnswer } : {}),
            findings: items.map((f, i) => ({ id: i + 1, ...f })),
            droppedCount: fr?.dropped.length ?? 0,
            findingsStatus,
            findingsResultStatus: t.findingsResultStatus ?? classifyFindingsResult(fr),
            selector, ...(selector === "base" ? { base: args.base } : {}),
            baseSha: artifactSource.baseSha, headSha: artifactSource.headSha, paths: artifactSource.paths,
            coverage: mcpCoverage(coverageOf(rec)!),
            policy: policy ? { localOnly: policy.localOnly, noSave: policy.noSave, dropped } : null,
            ...(t.rankingFallback ? { rankingFallback: t.rankingFallback } : {}),
            ...(t.chairInputMemberIds ? { chairInputMemberIds: t.chairInputMemberIds } : {}),
            skippedMembers, stageFailures: failures, usage: t.usage ?? [], stageTimings: t.stageTimings ?? [], warnings,
          };
          const body = t.verdict ?? t.soloReview?.text ?? t.singleMemberAnswer?.text ?? `${t.error ?? "no verdict"}`;
          const findingsText = ["", "Findings", ...findingsBodyLines(fr)];
          const usage = summarizeUsage(t);
          const text = [body, ...findingsText, ...(warnings.length ? ["", ...warnings] : []), ...(usage.length ? ["", "── usage ──", ...usage] : [])].join("\n");
          const result = outcome === "no_verdict" || outcome === "failed"
            ? fail(`${outcome === "failed" ? "FAILED" : "NO_VERDICT"}: ${text}`, { ...structured, code: outcome === "failed" ? "FAILED" : "NO_VERDICT" })
            : { content: [{ type: "text" as const, text }], structuredContent: structured };
          return limitReviewResult(result, { findings: fr, coverage: coverageOf(rec)!, body, saveStatus }) as typeof result;
        } finally {
          clearTimeout(timer);
          slots.active--;
        }
      },
    );
    server.registerTool(
      "recheck_diff",
      {
        title: "Recheck saved review findings against the bound worktree",
        description:
          "After fixing code, checks whether findings from an earlier review_diff run (same worktree, saved) are resolved: at most one " +
          "low-effort model call over the current patch of the findings' files. Status is one model's judgement, not a test run. " +
          "still_present and cant_tell are normal results. Shares run slots with the other tools; 120 s deadline.",
        inputSchema: advertisedRecheckSchema,
      },
      async (raw, ctx) => {
        const refuse = (code: string, message: string) => fail(`${code}: ${message}`, { code, message });
        const parsed = recheckInputSchema.safeParse(raw ?? {});
        if (!parsed.success) {
          const i = parsed.error.issues[0];
          return refuse("INVALID_INPUT", `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
        }
        const args = parsed.data;
        if (args.member !== undefined && !ALL_MEMBERS.includes(args.member)) return refuse("INVALID_INPUT", `unknown member "${args.member}"; valid: ${ALL_MEMBERS.join(", ")}`);
        const spec = args.findings === "all" ? "all" : [...new Set(args.findings)].sort((a, b) => a - b).join(",");
        if (slots.active >= MAX_ACTIVE_RUNS) return refuse("BUSY", `council busy: ${MAX_ACTIVE_RUNS} runs already active, try again shortly`);
        slots.active++;
        const deadline = new AbortController();
        let deadlineHit = false;
        const deadlineMs = deps.recheckDeadlineMs ?? RECHECK_DEADLINE_MS;
        const deadlineAt = Date.now() + deadlineMs;
        const timer = setTimeout(() => {
          if (ctx.mcpReq.signal.aborted) return;
          deadlineHit = true;
          deadline.abort();
        }, deadlineMs);
        timer.unref();
        const signal = AbortSignal.any([ctx.mcpReq.signal, deadline.signal]);
        try {
          const { root } = binding;
          const probe = { signal, timeoutMs: deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS };
          const interrupted = () => ctx.mcpReq.signal.aborted ? refuse("CANCELLED", "cancelled")
            : deadlineHit ? refuse("DEADLINE_EXCEEDED", `deadline reached after ${Math.round(deadlineMs / 1000)}s`) : undefined;
          try { await revalidate(binding, probe); }
          catch (e) {
            const r = interrupted();
            if (r) return r;
            if (!(e instanceof WorkspaceError)) throw e;
            return refuse("WORKTREE_UNAVAILABLE", `the bound worktree is unavailable (${e.message})`);
          }
          let policy;
          try {
            if ((await strictWorkspaceOfAsync(root, probe)) !== root) return refuse("WORKTREE_UNAVAILABLE", "the bound worktree is unavailable");
            policy = await readPolicy(deps.policyHome ?? userInfo().homedir, root);
          } catch (e) {
            const r = interrupted();
            if (r) return r;
            if (!(e instanceof WorkspaceError || e instanceof PolicyError)) throw e;
            return refuse("POLICY_UNVERIFIABLE", `Cannot verify workspace policy (${e.message})`);
          }
          let prep, ex;
          try {
            prep = await prepareRecheck({ workspace: root, policy: policy ?? null, parentId: args.runId, spec, ...(args.member ? { member: args.member } : {}), cwd: root, signal });
            if (isOpError(prep)) return refuse(prep.code, prep.message);
            if (prep.overCap) return refuse("EVIDENCE_TOO_LARGE", prep.overCap);
            ex = await executeRecheck(prep, { signal, deadlineAt, rosterCwd: root, deps });
          } catch (e) {
            if (signal.aborted) return interrupted() ?? refuse("CANCELLED", "cancelled");
            throw e;
          }
          if ("aborted" in ex) return interrupted() ?? refuse("CANCELLED", "cancelled");
          // A failure can land just past the deadline, before its timer has fired.
          if (isOpError(ex)) return Date.now() >= deadlineAt ? refuse("DEADLINE_EXCEEDED", `deadline reached after ${Math.round(deadlineMs / 1000)}s`) : refuse(ex.code, ex.message);
          if (signal.aborted) return interrupted()!;
          clearTimeout(timer); // the rows are complete: a deadline can no longer throw them away
          if (ctx.mcpReq.signal.aborted) return refuse("CANCELLED", "cancelled");

          const warnings: string[] = [];
          let childId: string | null = null;
          if (!args.noSave && !policy?.noSave) {
            const rec = recheckChildRecord(prep, ex, root);
            try { await (deps.saveRun ?? saveRun)(rec); childId = rec.runId; }
            catch (e) { warnings.push(`could not save recheck: ${(e as Error).message}`); }
          }
          const text = [...ex.rows.map(recheckRowLine), ...(ex.calls === 0 ? [NO_CALL_NOTE] : []), `status is one model's judgement (${prep.member}), not a test run`, ...warnings].join("\n");
          const result = {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              parentRunId: prep.parent.runId, runId: childId, saved: childId !== null, member: prep.member, baseSha: prep.baseSha, headSha: prep.headSha, rows: ex.rows,
              diagnostics: { settled: prep.evidence.settled.map((r) => ({ id: r.id, reason: r.reason, reasonCode: r.reasonCode })), replyErrors: ex.replyErrors },
              usage: ex.usage, warnings,
            },
          };
          if (Buffer.byteLength(JSON.stringify(result)) <= MAX_RESULT_BYTES) return result;
          const message = `the result exceeds ${MAX_RESULT_BYTES} bytes${childId ? "; see the saved run" : ""}`;
          return fail(`RESULT_TOO_LARGE: ${message}`, { code: "RESULT_TOO_LARGE", message, runId: childId, saved: childId !== null });
        } finally {
          clearTimeout(timer);
          slots.active--;
        }
      },
    );
  }
  return server;
}

/** `council mcp`: serve the tools over stdio until the client closes stdin. Returns an exit code only when the launch is refused. */
/** `policyHome`: the account home main() was given (tests inject a temp one; absent: the OS account's home). */
export function serveMcp(policyHome?: string, worktree?: string, cwd: string = process.cwd()): number | void {
  let bound: WorktreeBinding | undefined;
  if (worktree !== undefined) {
    try { bound = bindWorktree(worktree, cwd); }
    catch (e) { console.error(`council mcp: --worktree ${worktree}: ${(e as Error).message}`); return 2; } // stderr: stdout is the protocol
    console.error(`council mcp: bound to worktree ${bound.root}`);
  }
  // Default signal death skips "exit" handlers; exiting explicitly lets spawn.ts kill members.
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
  process.once("SIGHUP", () => process.exit(129));
  serveStdio(() => buildMcpServer({ ...realDeps, policyHome, ...(bound ? { worktree: bound } : {}) }));
}
