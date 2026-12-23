import { CANCELLED_ERROR, MEMBER_FIRST_OUTPUT_GRACE_MS, MEMBER_IDLE_TIMEOUT_MS, REVIEW_EVAL_FULL_WALL_CAP_SEC, REVIEW_EVAL_SOLO_WALL_CAP_SEC } from "./config.js";
import { runCouncil } from "./council.js";
import { classifyFindingsResult, DiffFile, parseUnifiedDiff } from "./findings.js";
import { usableAnswerIds } from "./outcome.js";
import { escapeMd } from "./run-record.js";
import { AskOptions, CouncilMember, Finding, MemberErrorKind, MemberId, RunOutcome, Stage, StageTiming, TimeoutReason, Transcript } from "./types.js";

/** The one review task every arm gets. */
export const REVIEW_EVAL_QUESTION = "Review this patch for correctness, security and reliability defects. If it has none, say so.";

export interface ReviewAnchor { path: string; side: "new" | "old"; line: number; tolerance: number }
export interface ReviewDefect { id: string; description: string; accept: string[]; anchors: ReviewAnchor[] }
export interface ReviewFixture { id: string; patch: string; files: DiffFile[]; defects: ReviewDefect[] }
export interface ReviewSuite { version: 1; fixtures: ReviewFixture[] }

const SLUG_RE = /^[a-z0-9-]{1,32}$/;
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);

/** Validate the review manifest and load each patch through `readPatch` (the CLI reads files; the engine does no I/O). */
export function parseReviewSuite(manifest: unknown, readPatch: (file: string) => string | undefined): ReviewSuite {
  const m = obj(manifest);
  if (!m || m.version !== 1) throw new Error("review manifest: version must be 1");
  if (!Array.isArray(m.fixtures) || m.fixtures.length === 0) throw new Error("review manifest: fixtures must be a non-empty array");
  const ids = new Set<string>();
  const unique = (id: string, where: string) => {
    if (ids.has(id)) throw new Error(`${where}: duplicate id ${id}`);
    ids.add(id);
  };
  const fixtures = m.fixtures.map((raw: unknown, i: number): ReviewFixture => {
    const f = obj(raw);
    if (!f || typeof f.id !== "string" || !SLUG_RE.test(f.id)) throw new Error(`fixture #${i + 1}: id must match ${SLUG_RE}`);
    const where = `fixture ${f.id}`;
    unique(f.id, where);
    const patch = readPatch(`${f.id}.patch`);
    if (patch === undefined) throw new Error(`${where}: missing patch ${f.id}.patch`);
    const files = parseUnifiedDiff(patch);
    if (files.length === 0) throw new Error(`${where}: patch has no files`);
    if (!Array.isArray(f.defects)) throw new Error(`${where}: defects must be an array`);
    const defects = f.defects.map((rawD: unknown, j: number): ReviewDefect => {
      const d = obj(rawD);
      if (!d || typeof d.id !== "string" || !SLUG_RE.test(d.id)) throw new Error(`${where} defect #${j + 1}: id must match ${SLUG_RE}`);
      const dw = `${where} defect ${d.id}`;
      unique(d.id, dw);
      if (typeof d.description !== "string" || !d.description.trim()) throw new Error(`${dw}: description must be a non-empty string`);
      if (!Array.isArray(d.accept) || d.accept.length === 0 || d.accept.some((a) => typeof a !== "string" || !norm(a))) throw new Error(`${dw}: accept must be a non-empty list of phrases`);
      if (!Array.isArray(d.anchors) || d.anchors.length === 0) throw new Error(`${dw}: anchors must be a non-empty list`);
      const anchors = d.anchors.map((rawA: unknown): ReviewAnchor => {
        const a = obj(rawA);
        if (!a || typeof a.path !== "string" || !Number.isInteger(a.line)) throw new Error(`${dw}: anchor needs a path and an integer line`);
        if (a.side !== "new" && a.side !== "old") throw new Error(`${dw}: anchor side must be "new" or "old"`);
        const tolerance = a.tolerance ?? 0;
        if (typeof tolerance !== "number" || !Number.isInteger(tolerance) || tolerance < 0 || tolerance > 2) throw new Error(`${dw}: anchor tolerance must be an integer 0..2`);
        const anchor: ReviewAnchor = { path: a.path, side: a.side as "new" | "old", line: a.line as number, tolerance };
        if (!hunkAt(files, anchor.path, anchor.side, anchor.line)) throw new Error(`${dw}: anchor ${anchor.path}:${anchor.side}:${anchor.line} is not in a hunk of the patch`);
        return anchor;
      });
      return { id: d.id, description: d.description, accept: d.accept as string[], anchors };
    });
    return { id: f.id, patch, files, defects };
  });
  return { version: 1, fixtures };
}

/** Lowercase and collapse whitespace: accepted phrases match as substrings of this form. */
function norm(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

function hunkAt(files: DiffFile[], path: string, side: "new" | "old", line: number) {
  return files.filter((f) => f.path === path).flatMap((f) => f.hunks).find((h) => h.lines.some((l) => l[side] === line));
}

export interface ReviewScore {
  tp: number; fp: number; fn: number; matches: Array<{ finding: number; defect: string }>;
  /** Diagnostic only: an unmatched finding at an unmatched defect's location whose wording missed the accepted phrases. */
  phraseMisses: Array<{ finding: number; defect: string }>;
}

/** Score validated findings against a fixture's labels: a deterministic maximum one-to-one assignment
 *  (findings in the given order, defects in manifest order). Matched = TP, unmatched finding = FP, unmatched defect = FN. */
export function scoreFindings(findings: Finding[], defects: ReviewDefect[], files: DiffFile[]): ReviewScore {
  const atLocation = (f: Finding, d: ReviewDefect) => d.anchors.some((a) => {
    if (a.path !== f.path || a.side !== f.side || Math.abs(a.line - f.line) > a.tolerance) return false;
    const h = hunkAt(files, a.path, a.side, a.line);
    return !!h && h.lines.some((l) => l[a.side] === f.line);
  });
  const hasPhrase = (f: Finding, d: ReviewDefect) => {
    const text = `${norm(f.title)}\n${norm(f.impact)}`;
    return d.accept.some((p) => text.includes(norm(p)));
  };
  const qualifies = (f: Finding, d: ReviewDefect) => hasPhrase(f, d) && atLocation(f, d);
  const edges = findings.map((f) => defects.map((d, di) => (qualifies(f, d) ? di : -1)).filter((di) => di >= 0));
  const owner = new Array<number>(defects.length).fill(-1); // defect index -> finding index
  const augment = (fi: number, seen: Set<number>): boolean => {
    for (const di of edges[fi]) {
      if (seen.has(di)) continue;
      seen.add(di);
      if (owner[di] < 0 || augment(owner[di], seen)) { owner[di] = fi; return true; }
    }
    return false;
  };
  for (let fi = 0; fi < findings.length; fi++) augment(fi, new Set());
  const matches = owner.map((fi, di) => ({ finding: fi, defect: defects[di].id })).filter((x) => x.finding >= 0).sort((a, b) => a.finding - b.finding);
  const phraseMisses: ReviewScore["phraseMisses"] = [];
  findings.forEach((f, fi) => {
    if (owner.includes(fi)) return;
    defects.forEach((d, di) => { if (owner[di] < 0 && atLocation(f, d)) phraseMisses.push({ finding: fi, defect: d.id }); });
  });
  return { tp: matches.length, fp: findings.length - matches.length, fn: defects.length - matches.length, matches, phraseMisses };
}

export type ReviewArm = "quick" | "full" | "solo";
export type ReviewArmOutcome = "verdict" | "solo_review" | "single_member" | "no_verdict" | "failed";
const ARMS: ReviewArm[] = ["quick", "full", "solo"];

/** Why a member or arm ended; the two arm-level reasons exist only in the eval (the engine's TimeoutReason is untouched). */
export type ReviewFailureReason = TimeoutReason | "wall-cap" | "quick-deadline";

/** One diagnosable failure of a fixture arm; null = unknown. Never carries raw provider output. */
export interface ReviewFailure {
  memberId: MemberId | null;
  stage: Stage | "arm";
  kind: MemberErrorKind | "findings_parse" | "no_review";
  timeoutReason: ReviewFailureReason | null;
  elapsedMs: number | null;
  message: string;
}

export interface ReviewEvalBudgets {
  quick?: { wallSec: number; answerCutoffSec: number; chairReserveSec: number };
  full?: { wallSec: number };
  solo?: { wallSec: number };
  perCall: { firstOutputGraceSec: number; idleSec: number; ceilingSec: number };
}

export interface ReviewArmResult extends ReviewScore {
  outcome: ReviewArmOutcome;
  /** A non-empty prose verdict. */
  verdict: boolean;
  findingsStatus: "ok" | "parse_error" | "none";
  parseError?: string;
  findings: Finding[];
  /** Findings the checker dropped (not grounded in the patch). */
  dropped: number;
  /** Clean fixtures only: a verdict with a valid, empty findings block. */
  cleanPass?: boolean;
  wallMs: number;
  /** Every model dispatch attempt (retries, fallbacks, failures and cutoffs included; queued cancellations not). */
  calls: number;
  chairId?: MemberId | null;
  /** Members that received a chair call, in order (a failed synthesis included); chairId is the one that succeeded. */
  chairAttempts?: MemberId[];
  stageTimings?: StageTiming[];
  cutoffMembers?: MemberId[];
  /** Full arm only: every ballot failed and the chair synthesized the unranked openings. */
  rankingFallback?: "no_valid_ballots";
  /** Quick arm only. */
  budget?: { deadlineSec: number; chairReserveSec: number; answerCutoffMs: number };
  deadlineHit?: boolean;
  /** Solo and full arms: the arm's wall cap fired. */
  wallCapHit?: boolean;
  /** Absent on results saved before failure rows existed. */
  failures?: ReviewFailure[];
}

export interface ReviewFixtureResult {
  id: string;
  /** Number of labelled defects (0 = clean control). */
  labels: number;
  arms: Partial<Record<ReviewArm, ReviewArmResult>>;
}

/** What the run was asked to do; readers fall back to all three arms for results saved before it existed. */
export interface ReviewEvalPlan { fixtures: string[]; arms: ReviewArm[]; chair?: MemberId; solo?: MemberId }

export interface ReviewPhraseMissRow {
  fixture: string; arm: ReviewArm; path: string; side: "new" | "old"; line: number; title: string; impact: string; defect: string; accept: string[];
}

export interface ReviewArmSummary {
  precision: number | null;
  recall: number | null;
  tp: number; fp: number; fn: number;
  verdictRate: number | null;
  cleanPassRate: number | null;
  parseFailures: number;
  dropped: number;
  medianWallMs: number | null;
  calls: number;
  failed: number; singleMember: number; noVerdict: number;
}

export interface ReviewEvalResult {
  cancelled?: boolean;
  members: MemberId[];
  budget: { deadlineSec: number; chairReserveSec: number };
  /** The timers that applied to the selected arms; absent on legacy results. */
  budgets?: ReviewEvalBudgets;
  /** Calls spent in total, including an unfinished fixture. */
  totalCalls: number;
  fixtures: ReviewFixtureResult[];
  summary: Partial<Record<ReviewArm, ReviewArmSummary>>;
  plan?: ReviewEvalPlan;
  phraseMisses?: ReviewPhraseMissRow[];
}

export interface ReviewEvalOptions {
  fixtures: ReviewFixture[];
  members: CouncilMember[];
  /** Arms to run (default all three); always run in canonical order. */
  arms?: ReviewArm[];
  /** Chair of quick and full: default `claude` if in `members`, else the first member. */
  chair?: MemberId;
  /** Solo reviewer: default the resolved chair. */
  solo?: MemberId;
  quick: { deadlineSec: number; chairReserveSec: number };
  /** Per-fixture wall caps of the solo and full arms (defaults from config). */
  wallCaps?: { soloSec?: number; fullSec?: number };
  timeoutMs: number;
  signal?: AbortSignal;
  /** Monotonic ms clock (default performance.now). */
  now?: () => number;
  shuffle?: <T>(items: T[]) => T[];
  onProgress?: (message: string) => void;
}

/** The timers that apply to the selected arms, resolved once for the estimate, the report and the saved result. */
export function reviewEvalBudgets(
  arms: ReviewArm[],
  o: { quick: { deadlineSec: number; chairReserveSec: number }; wallCaps?: { soloSec?: number; fullSec?: number }; timeoutMs: number },
): ReviewEvalBudgets {
  const { deadlineSec, chairReserveSec } = o.quick;
  return {
    ...(arms.includes("quick") ? { quick: { wallSec: deadlineSec, answerCutoffSec: deadlineSec - chairReserveSec, chairReserveSec } } : {}),
    ...(arms.includes("full") ? { full: { wallSec: o.wallCaps?.fullSec ?? REVIEW_EVAL_FULL_WALL_CAP_SEC } } : {}),
    ...(arms.includes("solo") ? { solo: { wallSec: o.wallCaps?.soloSec ?? REVIEW_EVAL_SOLO_WALL_CAP_SEC } } : {}),
    perCall: { firstOutputGraceSec: MEMBER_FIRST_OUTPUT_GRACE_MS / 1000, idleSec: MEMBER_IDLE_TIMEOUT_MS / 1000, ceilingSec: o.timeoutMs / 1000 },
  };
}

export function formatReviewBudgets(b: ReviewEvalBudgets): string {
  const segs = [
    b.quick && `quick ${b.quick.wallSec}s wall, ${b.quick.answerCutoffSec}s answer cutoff, ${b.quick.chairReserveSec}s chair reserve.`,
    b.full && `Full ${b.full.wallSec}s wall.`,
    b.solo && `Solo ${b.solo.wallSec}s wall.`,
  ].filter(Boolean).join(" ");
  const p = b.perCall;
  return `Budgets per fixture — ${segs} Per call after dispatch — ${p.firstOutputGraceSec}s first-output grace, ${p.idleSec}s stream idle, ${p.ceilingSec}s ceiling. The earliest applicable timer wins.`;
}

/** Count every dispatch: at spawn for members that report it (a queued cancellation never spawns), else when ask starts. */
function counting(m: CouncilMember, counter: { n: number }): CouncilMember {
  return Object.assign(Object.create(m) as CouncilMember, {
    async *ask(prompt: string, signal: AbortSignal, opts?: AskOptions) {
      if (!m.reportsSpawn) counter.n++;
      yield* m.ask(prompt, signal, m.reportsSpawn ? { ...opts, onSpawn: () => { counter.n++; opts?.onSpawn?.(); } } : opts);
    },
  });
}

/** Fixed diagnostic text for a member error: a message can carry provider output (e.g. a stdout tail), so it is never copied. */
function diagnostic(kind: MemberErrorKind, reason: ReviewFailureReason | null, message: string): string {
  if (kind === "exit") { const code = /^exit (\d+)/.exec(message)?.[1]; return code ? `exited with code ${code}` : "provider error"; }
  if (kind === "timeout") return reason === "no-output" ? "no output within grace" : reason === "idle" ? "stream idle" : reason === "cutoff" ? "cut off at answer deadline" : "hit ceiling";
  return { empty: "produced no output", parse: "unparseable output", invalid: "invalid ranking", cancelled: "cancelled" }[kind];
}

/** Failure rows of one arm: one per terminal member error, plus arm-level rows for a cap, a findings parse error or a missing review.
 *  Messages are fixed diagnostics; neither the error's message nor its `raw` text is copied. */
export function armFailures(
  t: Transcript, arm: ReviewArm,
  ctx: { capHit?: "wall-cap" | "quick-deadline"; capElapsedMs?: number; capSec?: number; outcome: ReviewArmOutcome; findingsStatus: "ok" | "parse_error" | "none"; parseError?: string },
): ReviewFailure[] {
  const rows: ReviewFailure[] = t.errors.map((e) => {
    const usage = t.usage?.find((u) => u.stage === e.stage && u.memberId === e.memberId && !u.round);
    // A cancel that carries a reason: the member's own timeout fired first and the cap only caught its cleanup.
    const ownTimeout = !!ctx.capHit && e.kind === "cancelled" && !!e.timeoutReason;
    const kind = ownTimeout ? "timeout" : e.kind;
    const timeoutReason: ReviewFailureReason | null =
      e.stage === "answer" && e.kind === "cancelled" && t.cutoffMembers?.includes(e.memberId) ? "cutoff"
      : ctx.capHit && e.kind === "cancelled" && !ownTimeout ? ctx.capHit
      : e.timeoutReason ?? null;
    return { memberId: e.memberId, stage: e.stage, kind, timeoutReason, elapsedMs: e.elapsedMs ?? usage?.elapsedMs ?? null, message: diagnostic(kind, timeoutReason, e.message) };
  });
  if (ctx.capHit) {
    rows.push({
      memberId: null, stage: "arm", kind: "timeout", timeoutReason: ctx.capHit, elapsedMs: ctx.capElapsedMs ?? null,
      message: ctx.capHit === "quick-deadline" ? `quick deadline ${ctx.capSec}s reached` : `${arm} wall cap ${ctx.capSec}s reached`,
    });
  }
  if (ctx.findingsStatus === "parse_error") {
    const memberId = arm === "solo" ? (t.soloReview?.memberId ?? Object.keys(t.answers)[0] ?? null) : t.chairmanId;
    const stage = arm === "solo" ? "answer" : "chairman";
    const elapsedMs = t.usage?.find((u) => u.stage === stage && u.memberId === memberId && !u.round)?.elapsedMs ?? null;
    rows.push({ memberId, stage, kind: "findings_parse", timeoutReason: null, elapsedMs, message: ctx.parseError ?? "no findings result" });
  }
  if (rows.length === 0 && ctx.outcome !== "verdict" && ctx.outcome !== "solo_review") {
    rows.push({ memberId: null, stage: "arm", kind: "no_review", timeoutReason: null, elapsedMs: null, message: `no review (${ctx.outcome})` });
  }
  return rows;
}

const OUTCOMES: Record<RunOutcome, ReviewArmOutcome> = {
  council_verdict: "verdict", single_member_answer: "single_member", solo_review: "solo_review", no_verdict: "no_verdict", failed: "failed", cancelled: "failed",
};

/** Build an arm record from what the arm produced; anything but a verdict with a valid findings block scores zero findings. */
function armRecord(fx: ReviewFixture, o: {
  outcome: ReviewArmOutcome; verdict: boolean; findings?: { items: Finding[]; dropped: unknown[]; parseError?: string }; wallMs: number; calls: number;
}): ReviewArmResult {
  const reviewed = o.outcome === "verdict" || o.outcome === "solo_review";
  const scored = reviewed && o.findings && !o.findings.parseError;
  const findingsStatus = !reviewed ? "none" : scored ? "ok" : "parse_error";
  const items = scored ? o.findings!.items : [];
  const score = scored ? scoreFindings(items, fx.defects, fx.files) : { tp: 0, fp: 0, fn: fx.defects.length, matches: [], phraseMisses: [] };
  return {
    outcome: o.outcome, verdict: o.verdict, findingsStatus,
    ...(findingsStatus === "parse_error" ? { parseError: o.findings?.parseError ?? "no findings result" } : {}),
    findings: items, dropped: o.findings?.dropped.length ?? 0, ...score,
    ...(fx.defects.length === 0 ? { cleanPass: reviewed && o.verdict && classifyFindingsResult(o.findings) === "empty" } : {}),
    wallMs: o.wallMs, calls: o.calls,
  };
}

export async function runReviewEval(opts: ReviewEvalOptions): Promise<ReviewEvalResult> {
  const now = opts.now ?? (() => performance.now());
  const arms = ARMS.filter((a) => (opts.arms ?? ARMS).includes(a));
  const byId = (id: MemberId) => opts.members.find((m) => m.id === id);
  const chair = opts.chair ?? (byId("claude") ? "claude" : opts.members[0]?.id);
  const soloId = opts.solo ?? chair;
  const needChair = arms.includes("quick") || arms.includes("full");
  if (needChair && !(chair && byId(chair))) throw new Error(`review eval: chair ${chair} is not in members`);
  const soloMember = arms.includes("solo") ? (soloId ? byId(soloId) : undefined) : undefined;
  if (arms.includes("solo") && !soloMember) throw new Error(`review eval: solo reviewer ${soloId} is not in members`);
  const plan: ReviewEvalPlan = {
    fixtures: opts.fixtures.map((f) => f.id), arms,
    ...(needChair ? { chair } : {}), ...(soloMember ? { solo: soloMember.id } : {}),
  };
  const { deadlineSec, chairReserveSec } = opts.quick;
  const budgets = reviewEvalBudgets(arms, { quick: opts.quick, wallCaps: opts.wallCaps, timeoutMs: opts.timeoutMs });
  const results: ReviewFixtureResult[] = [];
  let totalCalls = 0;
  let cancelled = false;

  const runArm = async (fx: ReviewFixture, arm: ReviewArm): Promise<ReviewArmResult> => {
    const counter = { n: 0 };
    const controller = new AbortController();
    const link = () => controller.abort();
    if (opts.signal?.aborted) controller.abort(); else opts.signal?.addEventListener("abort", link);
    let deadlineHit = false;
    let wallCapHit = false;
    let capElapsedMs = 0;
    const t0 = now();
    // Each arm has one timer: quick its deadline, solo and full their wall cap. It spans queueing, retries and chair fallback.
    const capSec = arm === "quick" ? deadlineSec : arm === "solo" ? budgets.solo!.wallSec : budgets.full!.wallSec;
    const deadlineTimer = setTimeout(() => {
      if (controller.signal.aborted) return; // a stop signal got there first: it stays a cancel
      if (arm === "quick") deadlineHit = true; else wallCapHit = true;
      capElapsedMs = now() - t0;
      controller.abort();
    }, capSec * 1000);
    deadlineTimer.unref();
    try {
      const roster = arm === "solo" ? [counting(soloMember!, counter)] : opts.members.map((m) => counting(m, counter));
      const answerCutoffMs = Math.max(0, (deadlineSec - chairReserveSec) * 1000 - (now() - t0));
      let transcript;
      for await (const e of runCouncil({
        question: REVIEW_EVAL_QUESTION, mode: "review", artifact: fx.patch, artifactKind: "git-diff", members: roster,
        rounds: 0, chairman: { mode: "fixed", id: arm === "solo" ? soloMember!.id : chair! }, timeoutMs: opts.timeoutMs, signal: controller.signal,
        ...(opts.shuffle ? { shuffle: opts.shuffle } : {}), singleAnswer: "return",
        ...(arm === "quick" ? { quick: true, answerCutoffMs } : {}), ...(arm === "solo" ? { soloReview: true } : {}),
      })) if (e.type === "done") transcript = e.transcript;
      const t = transcript!;
      // A cap or deadline abort surfaces as the engine's "cancelled"; it is a failed or empty run, not an eval cancel.
      const capped = (deadlineHit || wallCapHit) && t.error === CANCELLED_ERROR;
      const outcome = capped ? (arm !== "solo" && usableAnswerIds(t).length > 0 ? "no_verdict" : "failed") : OUTCOMES[t.outcome ?? (t.verdict !== null ? "council_verdict" : "failed")];
      const verdict = (outcome === "verdict" && (t.verdict ?? "").trim() !== "") || (outcome === "solo_review" && (t.soloReview?.text ?? "").trim() !== "");
      const rec = armRecord(fx, { outcome, verdict, findings: t.findings, wallMs: now() - t0, calls: counter.n });
      const failures = armFailures(t, arm, {
        ...(deadlineHit || wallCapHit ? { capHit: deadlineHit ? "quick-deadline" as const : "wall-cap" as const, capElapsedMs, capSec } : {}),
        outcome, findingsStatus: rec.findingsStatus, parseError: rec.parseError,
      });
      return {
        ...rec, failures, ...(arm === "solo" ? {} : { chairId: t.chairmanId, chairAttempts: (t.usage ?? []).filter((u) => u.stage === "chairman").map((u) => u.memberId) }),
        ...(t.stageTimings ? { stageTimings: t.stageTimings } : {}),
        ...(t.cutoffMembers ? { cutoffMembers: t.cutoffMembers } : {}),
        ...(t.rankingFallback ? { rankingFallback: t.rankingFallback } : {}),
        ...(arm === "quick" ? { budget: { deadlineSec, chairReserveSec, answerCutoffMs }, deadlineHit } : { wallCapHit }),
      };
    } finally {
      clearTimeout(deadlineTimer);
      opts.signal?.removeEventListener("abort", link);
    }
  };

  for (const [i, fx] of opts.fixtures.entries()) {
    const recs: Partial<Record<ReviewArm, ReviewArmResult>> = {};
    let done = true;
    for (let k = 0; k < arms.length; k++) {
      const arm = arms[(i + k) % arms.length];
      if (opts.signal?.aborted) { done = false; break; }
      opts.onProgress?.(`[${i + 1}/${opts.fixtures.length}] ${fx.id}: ${arm}…`);
      const rec = await runArm(fx, arm);
      totalCalls += rec.calls;
      if (opts.signal?.aborted) { done = false; break; }
      recs[arm] = rec;
    }
    if (!done) { cancelled = true; break; }
    results.push({ id: fx.id, labels: fx.defects.length, arms: recs });
  }

  return {
    ...(cancelled ? { cancelled } : {}),
    members: opts.members.map((m) => m.id),
    budget: { deadlineSec, chairReserveSec }, budgets,
    totalCalls, fixtures: results, summary: summarizeReviewEval(results, arms), plan,
    phraseMisses: results.flatMap((r) => {
      const fx = opts.fixtures.find((f) => f.id === r.id)!;
      return arms.flatMap((arm) => r.arms[arm]!.phraseMisses.map((pm): ReviewPhraseMissRow => {
        const f = r.arms[arm]!.findings[pm.finding];
        return { fixture: r.id, arm, path: f.path, side: f.side, line: f.line, title: f.title, impact: f.impact, defect: pm.defect, accept: fx.defects.find((d) => d.id === pm.defect)!.accept };
      }));
    }),
  };
}

const ratio = (a: number, b: number) => (b === 0 ? null : a / b);
const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export function summarizeReviewEval(fixtures: ReviewFixtureResult[], arms: ReviewArm[] = ARMS.filter((a) => fixtures.some((f) => f.arms[a]))): Partial<Record<ReviewArm, ReviewArmSummary>> {
  const out: Partial<Record<ReviewArm, ReviewArmSummary>> = {};
  for (const arm of arms) {
    const rs = fixtures.map((f) => f.arms[arm]!);
    const sum = (f: (r: ReviewArmResult) => number) => rs.reduce((n, r) => n + f(r), 0);
    const tp = sum((r) => r.tp), fp = sum((r) => r.fp), fn = sum((r) => r.fn);
    const clean = rs.filter((r) => r.cleanPass !== undefined);
    out[arm] = {
      precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), tp, fp, fn,
      verdictRate: ratio(rs.filter((r) => r.verdict).length, rs.length),
      cleanPassRate: ratio(clean.filter((r) => r.cleanPass).length, clean.length),
      parseFailures: rs.filter((r) => r.findingsStatus === "parse_error").length,
      dropped: sum((r) => r.dropped),
      medianWallMs: median(rs.map((r) => r.wallMs)),
      calls: sum((r) => r.calls),
      failed: rs.filter((r) => r.outcome === "failed").length,
      singleMember: rs.filter((r) => r.outcome === "single_member").length,
      noVerdict: rs.filter((r) => r.outcome === "no_verdict").length,
    };
  }
  return out;
}

/** A Markdown table cell: model text may hold pipes or line breaks. */
const cell = (s: string) => s.replace(/\r?\n|\r/g, " ").replace(/\|/g, "\\|");
const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
const secs = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 1000).toFixed(1)}s`);

export function renderReviewEvalMarkdown(r: ReviewEvalResult, effort?: string): string {
  const { deadlineSec, chairReserveSec } = r.budget;
  const arms = r.plan?.arms ?? ARMS;
  const plan = r.plan;
  const lines = [
    `# Council review eval`,
    ``,
    ...(r.cancelled ? [`> **Incomplete:** the run was cancelled; only fixtures where all selected arms finished are summarised (${r.totalCalls} calls were spent in total).`, ``] : []),
    // Legacy results (no budgets) keep the old quick-only wording; new ones print the timers that applied.
    `Members: ${r.members.join(", ")}${effort ? `; effort: ${effort}` : ""}; ${r.budgets ? "" : `quick deadline ${deadlineSec}s, chair reserve ${chairReserveSec}s (answer cutoff ${deadlineSec - chairReserveSec}s); `}${r.fixtures.length} fixtures, ${r.totalCalls} calls.`,
    ...(r.budgets ? [`Budgets: ${formatReviewBudgets(r.budgets)}`] : []),
    ...(plan ? [`Plan: fixtures ${plan.fixtures.join(",")}; arms ${plan.arms.join(",")}${plan.chair ? `; chair ${plan.chair}` : ""}${plan.solo ? `; solo ${plan.solo}` : ""}.`] : []),
    ``,
    `| arm | verdict rate | clean pass | precision | recall | TP/FP/FN | parse failures | dropped | median wall | calls | failures |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
  ];
  for (const arm of arms) {
    const s = r.summary[arm]!;
    const fails = [s.failed && `${s.failed} failed`, s.singleMember && `${s.singleMember} single-member`, s.noVerdict && `${s.noVerdict} no verdict`].filter(Boolean).join(", ") || "none";
    lines.push(`| ${arm} | ${pct(s.verdictRate)} | ${pct(s.cleanPassRate)} | ${pct(s.precision)} | ${pct(s.recall)} | ${s.tp}/${s.fp}/${s.fn} | ${s.parseFailures} | ${s.dropped} | ${secs(s.medianWallMs)} | ${s.calls} | ${fails} |`);
  }
  lines.push(``, `| fixture | labels | ${arms.map((a) => `${a} outcome | ${a} TP/FP/FN`).join(" | ")} |`, `| --- | --- | ${arms.map(() => "--- | ---").join(" | ")} |`);
  for (const f of r.fixtures) {
    const cells = arms.flatMap((a) => {
      const x = f.arms[a]!;
      const notes = [x.rankingFallback && "unranked", a !== "solo" && plan && x.chairId !== plan.chair && (x.chairId ? `chair ${x.chairId}` : `no chair; tried ${x.chairAttempts?.join(", ") || "none"}`)].filter(Boolean).join(", ");
      return [`${x.outcome}${notes ? ` (${notes})` : ""}`, `${x.tp}/${x.fp}/${x.fn}`];
    });
    lines.push(`| ${f.id} | ${f.labels} | ${cells.join(" | ")} |`);
  }
  lines.push(``, `## Failures`, ``);
  const rows = r.fixtures.flatMap((f) => arms.flatMap((a) => (f.arms[a]?.failures ?? []).map((x) => ({ fixture: f.id, arm: a, ...x }))));
  if (r.fixtures.some((f) => arms.some((a) => f.arms[a] && !f.arms[a]!.failures))) lines.push(`Failures: diagnostics unavailable (saved before failure rows existed).`);
  else if (rows.length === 0) lines.push(`Failures: none.`);
  else {
    lines.push(`| fixture | arm | member | stage | kind | reason | elapsed | message |`, `| --- | --- | --- | --- | --- | --- | --- | --- |`);
    for (const x of rows) lines.push(`| ${x.fixture} | ${x.arm} | ${x.memberId ?? "n/a"} | ${x.stage} | ${x.kind} | ${x.timeoutReason ?? "n/a"} | ${secs(x.elapsedMs)} | ${escapeMd(x.message)} |`);
  }
  lines.push(``, `## Phrase misses`, ``);
  if (!r.phraseMisses?.length) lines.push(`Phrase misses: none.`);
  else {
    lines.push(`| arm | fixture | citation | title | impact | defect | accepted phrases |`, `| --- | --- | --- | --- | --- | --- | --- |`);
    for (const m of r.phraseMisses) lines.push(`| ${m.arm} | ${m.fixture} | ${cell(`${m.path}:${m.side}:${m.line}`)} | ${cell(m.title)} | ${cell(m.impact)} | ${cell(m.defect)} | ${cell(m.accept.join("; "))} |`);
  }
  lines.push(
    ``,
    `Live runs keep the answer key out of members' cwd and environment hints only; a member that searches the disk could still find it.`,
    ``,
    `A finding scores when its path, side and line match a labelled defect and its title or impact contains one of the defect's accepted phrases. A correct paraphrase that is not on a defect's accepted list is scored as a miss.`,
    ``,
    `Phrase misses are diagnostics: they list unmatched findings at an unmatched defect's location and do not change any score.`,
    ``,
    `The solo arm runs the production one-reviewer path (R3-P3), so a findings-only solo reply is \`failed\` where older runs showed \`no_verdict\`; keep that in mind when comparing with older results.`,
  );
  return lines.join("\n");
}

/** Arms a smoke script should treat as broken: no review, a blank verdict, a findings parse error or a hit wall cap.
 *  Recovered member failures, dropped findings and scores do not count. Entries read `<fixture> <arm> (<reason>)`. */
export function strictBreaches(r: ReviewEvalResult): string[] {
  const out: string[] = [];
  for (const f of r.fixtures) for (const arm of r.plan?.arms ?? ARMS) {
    const x = f.arms[arm];
    if (!x) continue;
    const reason = x.outcome !== "verdict" && x.outcome !== "solo_review" ? x.outcome : !x.verdict ? "blank verdict" : x.findingsStatus === "parse_error" ? "findings parse error" : x.wallCapHit ? "wall cap" : undefined;
    if (reason) out.push(`${f.id} ${arm} (${reason})`);
  }
  return out;
}
