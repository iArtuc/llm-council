import { buildAnonCouncilView, buildBallotView, fisherYates } from "./anonymize.js";
import { selectChairman, selectQuickChairman } from "./chairman.js";
import { CANCELLED_ERROR, MAX_ROUNDS } from "./config.js";
import { buildDissentContext, extractEvidenceAssessment, parseDecideSections, parseVerdictSections } from "./dissent.js";
import { classifyFindingsResult, extractFindings, parseUnifiedDiff, validateFindings } from "./findings.js";
import { disagreementScore } from "./disagreement.js";
import { runMember, resolveTimeouts } from "./member-run.js";
import { CONTEXT_RANK_NOTE, contextFilesNote, MODES, openingPrompt } from "./modes.js";
import { debatePrompt, parseDebateReply, repairRankPrompt } from "./prompts.js";
import { aggregate, parseRanking, rankingSchema } from "./ranking.js";
import { usableAnswerIds } from "./outcome.js";
import { stripThink } from "./think.js";
import {
  AskOptions,
  Ballot,
  RoundsSetting,
  CouncilEvent,
  CouncilMember,
  CouncilOptions,
  FindingsResult,
  LeaderboardEntry,
  MemberError,
  MemberErrorKind,
  MemberId,
  EvidenceAssessmentResult,
  MemberState,
  MemberTimeouts,
  MemberUsage,
  RunOutcome,
  Stage,
  StageTiming,
  TimeoutReason,
  Transcript,
  UsageEntry,
  VerdictSections,
} from "./types.js";

const QUORUM = 2;
/** Fewest ok members that can rank (and re-rank): with self-exclusion, two would each rank one answer. */
export const RANK_MIN_MEMBERS = 3;
/** Attempts per ballot: the first, then one repair or plain retry. */
export const BALLOT_ATTEMPTS = 2;
/** Debate rounds `"auto"` runs on high disagreement. */
export const AUTO_DEBATE_ROUNDS = 1;

export type ReviewShape = "solo" | "quick" | "full";
export interface ReviewCallBudget {
  maxCalls: number;
  maxDebateRounds: number;
  byStage: { answer: number; initialRank: number; debate: number; rerank: number; chairman: number };
}

/**
 * Worst-case model-call ceiling of a review run. Precondition: the run sets `singleAnswer: "return"`
 * (or `soloReview`), as CLI and MCP review do; it is review-only (a one-member non-review run makes 2 calls).
 * Pure: no clocks, no I/O. `null` for an empty roster.
 */
export function reviewCallBudget(i: { memberIds: readonly MemberId[]; quick: boolean; rounds: RoundsSetting }):
  { shape: ReviewShape; rounds: RoundsSetting; callBudget: ReviewCallBudget } | null {
  const n = new Set(i.memberIds).size;
  if (n === 0) return null;
  const mk = (shape: ReviewShape, rounds: RoundsSetting, R: number, by: Partial<ReviewCallBudget["byStage"]>) => {
    const byStage = { answer: 0, initialRank: 0, debate: 0, rerank: 0, chairman: 0, ...by };
    const maxCalls = byStage.answer + byStage.initialRank + byStage.debate + byStage.rerank + byStage.chairman;
    return { shape, rounds, callBudget: { maxCalls, maxDebateRounds: R, byStage } };
  };
  if (n === 1) return mk("solo", 0, 0, { answer: 1 });
  if (i.quick) return mk("quick", 0, 0, { answer: n, chairman: 1 });
  if (n < RANK_MIN_MEMBERS) return mk("full", 0, 0, { answer: n, chairman: n });
  // Mirror runCouncil's `wantDebate`: rounds run while `round <= want`, the re-rank runs when `want > 0` (NaN/negative: neither).
  const want = i.rounds === "auto" ? AUTO_DEBATE_ROUNDS : Math.min(i.rounds, MAX_ROUNDS);
  const R = want > 0 ? Math.floor(want) : 0;
  return mk("full", i.rounds, R, {
    answer: n,
    initialRank: BALLOT_ATTEMPTS * n,
    debate: R * n,
    rerank: want > 0 ? BALLOT_ATTEMPTS * n : 0,
    chairman: n,
  });
}
const SOLO_EMPTY = "reviewer returned only a findings block, no review";
let runCounter = 0;

function addUsage(a: MemberUsage, b: MemberUsage): MemberUsage {
  const out: MemberUsage = { ...a };
  for (const k of ["inputTokens", "outputTokens", "costUsd"] as const) {
    if (b[k] !== undefined) out[k] = (out[k] ?? 0) + b[k]!;
  }
  return out;
}

/** Collects per-member-per-stage wall-clock and whatever tokens the CLIs report. */
class UsageLog {
  readonly entries: UsageEntry[] = [];
  private pending = new Map<string, MemberUsage>();
  private retries = new Map<string, number>();
  private reasons = new Map<string, string>();

  askOpts(stage: Stage, round: number | undefined, id: MemberId): AskOptions {
    const k = `${stage}:${round ?? ""}:${id}`;
    return { onUsage: (u) => this.pending.set(k, addUsage(this.pending.get(k) ?? {}, u)) };
  }

  /** One more CLI call folded into this member's entry for the stage. */
  retried(stage: Stage, round: number | undefined, id: MemberId, reason?: string): void {
    const k = `${stage}:${round ?? ""}:${id}`;
    this.retries.set(k, (this.retries.get(k) ?? 0) + 1);
    if (reason && !this.reasons.has(k)) this.reasons.set(k, reason);
  }

  finish(stage: Stage, round: number | undefined, id: MemberId, elapsedMs: number, ok: boolean): void {
    const k = `${stage}:${round ?? ""}:${id}`;
    const u = this.pending.get(k) ?? {};
    const retries = this.retries.get(k) ?? 0;
    const retryReason = this.reasons.get(k);
    this.pending.delete(k);
    this.retries.delete(k);
    this.reasons.delete(k);
    this.entries.push({ stage, ...(round !== undefined ? { round } : {}), memberId: id, ok, elapsedMs, ...u,
      ...(retries ? { calls: 1 + retries } : {}), ...(retryReason ? { retryReason } : {}) });
  }
}

/**
 * Run all members concurrently for a stage, yielding member_chunk and
 * member_answer / member_error events as they arrive (live streaming).
 */
async function* runStageConcurrently(
  stage: Stage,
  members: CouncilMember[],
  promptFor: (m: CouncilMember) => string,
  timeouts: MemberTimeouts,
  onResult: (id: MemberId, text: string) => void,
  onError: (id: MemberId, err: MemberError, elapsedMs: number) => void,
  externalSignal?: AbortSignal,
  // Replaces the single runMember call (rank uses it for its parse-repair retry).
  run?: (m: CouncilMember, askOpts: AskOptions | undefined, onChunk: (chunk: string) => void) => Promise<string>,
  usage?: { log: UsageLog; round?: number },
  cutoffSignal?: AbortSignal,
): AsyncIterable<CouncilEvent> {
  const windows = resolveTimeouts(timeouts);
  const queue: CouncilEvent[] = [];
  let notify: (() => void) | null = null;
  let active = members.length;

  const push = (e: CouncilEvent) => {
    queue.push(e);
    notify?.();
    notify = null;
  };

  // Concurrency gate: members sharing a non-empty `concurrencyGroup` run one at a
  // time within this stage (e.g. local Ollama models never co-load), while members
  // in other groups or with no group run in parallel. Each grouped member waits on
  // the previous one in its group via a per-group promise chain.
  const groupTails = new Map<string, Promise<void>>();

  for (const m of members) {
    const group = m.concurrencyGroup;
    let gate: Promise<void> = Promise.resolve();
    let release: () => void = () => {};
    if (group) {
      gate = groupTails.get(group) ?? Promise.resolve();
      const next = new Promise<void>((r) => (release = r));
      groupTails.set(group, gate.then(() => next));
    }

    // Timing starts when the member actually runs (after the gate), so a queued
    // member's wait isn't counted against it — and runMember's timeout, started
    // inside runMember, likewise only begins once it is its turn.
    let start = Date.now();
    let started = false;
    gate
      .then(() => {
        // Cancelled while still queued: emit a terminal error, no member_start, no spawn.
        if (externalSignal?.aborted || cutoffSignal?.aborted) {
          const e = new MemberError(m.id, "cancelled", "cancelled");
          onError(m.id, e, 0);
          push({ type: "member_error", stage, memberId: m.id, kind: "cancelled", message: "cancelled", elapsedMs: 0 });
          return undefined;
        }
        // A member that reports its spawn starts then: until it gets a spawn slot it is queued,
        // and a cancel in the queue ends it with member_error and no member_start.
        const markStart = () => {
          if (started) return; // rank retries spawn again; one member_start per member per stage
          started = true;
          start = Date.now();
          push({ type: "member_start", stage, memberId: m.id, ...windows });
        };
        let askOpts = usage?.log.askOpts(stage, usage.round, m.id);
        if (m.reportsSpawn) {
          const outer = askOpts?.onSpawn;
          askOpts = { ...askOpts, onSpawn: () => { outer?.(); markStart(); } };
        } else {
          markStart();
        }
        const onChunk = (chunk: string) => push({ type: "member_chunk", stage, memberId: m.id, text: chunk });
        if (run) return run(m, askOpts, onChunk);
        return runMember(m, promptFor(m), timeouts, onChunk, externalSignal, askOpts, cutoffSignal);
      })
      .then((text) => {
        if (text === undefined) return; // skipped (cancelled-while-queued)
        usage?.log.finish(stage, usage.round, m.id, Date.now() - start, true);
        onResult(m.id, text);
        push({ type: "member_answer", stage, memberId: m.id, text });
      })
      .catch((err: unknown) => {
        const e =
          err instanceof MemberError ? err : new MemberError(m.id, "exit", String(err));
        // A member that never started (queued, or failed before spawn) ran for 0 ms.
        const elapsedMs = started ? Date.now() - start : 0;
        usage?.log.finish(stage, usage.round, m.id, elapsedMs, false);
        onError(m.id, e, elapsedMs);
        push({ type: "member_error", stage, memberId: m.id, kind: e.kind, message: e.message, raw: e.raw || undefined, elapsedMs, timeoutReason: e.timeoutReason });
      })
      .finally(() => {
        release(); // hand the group baton to the next member in this group
        active--;
        notify?.();
        notify = null;
      });
  }

  while (active > 0 || queue.length > 0) {
    if (queue.length > 0) {
      yield queue.shift()!;
      continue;
    }
    await new Promise<void>((r) => (notify = r));
  }
}

/**
 * Run one member to completion, yielding a chunk event per output chunk while it
 * streams, then returning the accumulated text (or throwing its MemberError).
 * Lets a single sequential member call (the chairman) surface chunk events the
 * same way the concurrent answer stage does, via a local queue drained by yield.
 */
async function* runMemberStreaming(
  member: CouncilMember,
  prompt: string,
  timeouts: MemberTimeouts,
  chunkEvent: (text: string) => CouncilEvent,
  signal?: AbortSignal,
  askOpts?: AskOptions,
): AsyncGenerator<CouncilEvent, string> {
  const queue: CouncilEvent[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  let text: string | undefined;
  let failure: unknown;
  const run = runMember(member, prompt, timeouts, (c) => {
    queue.push(chunkEvent(c));
    notify?.();
    notify = null;
  }, signal, askOpts)
    .then((t) => {
      text = t;
    }, (e) => {
      failure = e;
    })
    .finally(() => {
      done = true;
      notify?.();
      notify = null;
    });
  while (!done || queue.length > 0) {
    if (queue.length > 0) {
      yield queue.shift()!;
      continue;
    }
    await new Promise<void>((r) => (notify = r));
  }
  await run;
  if (failure !== undefined) throw failure;
  return text!;
}

/** A rank attempt either yields a ballot or fails with a (real) member error. */
type RankOutcome =
  | { ballot: Ballot; raw: string }
  | { error: { kind: MemberErrorKind; message: string; raw?: string; timeoutReason?: TimeoutReason } };

/** Result of a rank pass: successful ballots plus per-member failures. */
interface RankResult {
  ballots: Ballot[];
  failures: Array<{ memberId: MemberId; kind: MemberErrorKind; message: string; raw?: string; elapsedMs?: number; timeoutReason?: TimeoutReason }>;
}

/**
 * Run a full ranking pass for all members concurrently (same group gate as the
 * answer stage, so local models stay serialized), yielding member_start then a
 * terminal per reviewer live, and accumulating ballots/failures into `out` in
 * member order regardless of completion order.
 */
async function* rankMembersStream(
  members: CouncilMember[],
  answersById: Record<MemberId, string>,
  opts: CouncilOptions,
  rankFn: (question: string, view: ReturnType<typeof buildBallotView>, artifact?: string) => string,
  timeouts: MemberTimeouts,
  out: RankResult,
  log: UsageLog,
): AsyncIterable<CouncilEvent> {
  const shuffle = opts.shuffle ?? fisherYates;
  // Build views up front in member order so an injected shuffle is consumed deterministically.
  const views = new Map<MemberId, ReturnType<typeof buildBallotView>>();
  for (const reviewer of members) {
    const others: Record<MemberId, string> = {};
    for (const id of Object.keys(answersById)) {
      if (id !== reviewer.id) others[id] = answersById[id];
    }
    views.set(reviewer.id, buildBallotView(others, shuffle));
  }
  const ballots = new Map<MemberId, Ballot>();
  const failures = new Map<MemberId, RankResult["failures"][number]>();
  yield* runStageConcurrently(
    "rank",
    members,
    () => "",
    timeouts,
    () => {},
    (id, e, elapsedMs) => {
      failures.set(id, { memberId: id, kind: e.kind, message: e.message, raw: e.raw || undefined, elapsedMs, timeoutReason: e.timeoutReason });
    },
    opts.signal,
    async (reviewer, askOpts) => {
      const outcome = await rankWithRepair(reviewer, opts, views.get(reviewer.id)!, rankFn, timeouts, opts.signal, askOpts,
        (reason) => log.retried("rank", undefined, reviewer.id, reason));
      if ("error" in outcome) {
        const { kind, message, raw, timeoutReason } = outcome.error;
        throw new MemberError(reviewer.id, kind, message, raw ?? "", timeoutReason);
      }
      ballots.set(reviewer.id, outcome.ballot);
      return outcome.raw;
    },
    { log },
  );
  for (const m of members) {
    const b = ballots.get(m.id);
    if (b) out.ballots.push(b);
    const f = failures.get(m.id);
    if (f) out.failures.push(f);
  }
}

/** Solo replies: also accept an indented terminal findings fence (valid Markdown), so a block-only reply
 *  still counts as empty. Falls back to the raw text when no block is found, keeping prose untouched. */
function soloExtract(text: string): ReturnType<typeof extractFindings> {
  const ex = extractFindings(text.replace(/^[ \t]+(?=```)/gm, ""));
  return ex.parseError === "no findings block" ? extractFindings(text) : ex;
}

export async function* runCouncil(opts: CouncilOptions): AsyncIterable<CouncilEvent> {
  const runId = opts.runId ?? `run-${++runCounter}`;
  const signal = opts.signal;

  // Fix A: dedupe opts.members by id, preserving first occurrence.
  const seenIds = new Set<MemberId>();
  const members = opts.members.filter((m) => (seenIds.has(m.id) ? false : (seenIds.add(m.id), true)));

  const timeouts: MemberTimeouts = { hardCeilingMs: opts.timeoutMs };

  const defaultChairman = members[0]?.id ?? "";

  // Reasoning models (e.g. DeepSeek-R1) emit <think>…</think>; strip it from their
  // stored answers so it never reaches the chairman/debate prompts. The rank stage
  // strips defensively in ranking.ts regardless.
  const reasoningIds = new Set(members.filter((m) => m.reasoning).map((m) => m.id));
  const cleanAnswer = (id: MemberId, text: string) =>
    reasoningIds.has(id) ? stripThink(text) : text;

  const answers: Record<MemberId, string> = {};
  const states: Record<MemberId, MemberState> = {};
  const errors: Transcript["errors"] = [];
  const debateRounds: Array<Record<MemberId, string>> = [];
  for (const m of members) states[m.id] = "failed";
  const usage = new UsageLog();
  const stageTimings: StageTiming[] = [];
  const timeStage = (stage: Stage, round?: number) => {
    const t0 = Date.now();
    return () => stageTimings.push({ stage, ...(round !== undefined ? { round } : {}), elapsedMs: Date.now() - t0 });
  };

  const mode = opts.mode ?? "ask";
  const question = opts.question ?? "";
  const artifact = opts.artifact;
  const base = MODES[mode];
  // Attachments exist only when the CLI says so (with the patch slice); every added prompt line is gated on it.
  const ctxNote = opts.contextFiles && opts.findingsPatch !== undefined ? contextFilesNote(mode) : "";
  const findingsSource = opts.findingsPatch ?? artifact;
  const prompts: typeof base = ctxNote
    ? {
      ...base,
      rank: mode === "review" || mode === "critique" ? (q, v, a) => base.rank(q, v, a) + CONTEXT_RANK_NOTE : base.rank,
      chairman: (...args) => base.chairman(...args) + ctxNote,
    }
    : base;

  const opening = (solo: boolean) => openingPrompt({ mode, question, artifact, contextFiles: opts.contextFiles, findingsPatch: opts.findingsPatch, solo });

  yield { type: "run_start", runId, question };

  // --- Stage 1: opening answers (parallel, live-streaming) ---
  yield { type: "stage_start", stage: "answer", members: members.map((m) => m.id) };
  const endAnswer = timeStage("answer");
  const cutoff = new AbortController();
  // CLI-only one-reviewer diff review: one answer-stage call, then findings; no rank/debate/chair, no cutoff.
  const solo = opts.soloReview === true && (mode === "review" || mode === "critique") && opts.artifactKind === "git-diff" && !!artifact && members.length === 1;
  const hasCutoff = !solo && opts.answerCutoffMs !== undefined;
  // A spent budget aborts before dispatch, so every member ends queued (cancelled, never started).
  if (hasCutoff && opts.answerCutoffMs! <= 0) cutoff.abort();
  const cutoffTimer = hasCutoff && !cutoff.signal.aborted ? setTimeout(() => cutoff.abort(), opts.answerCutoffMs) : undefined;
  try {
  yield* runStageConcurrently(
    "answer",
    members,
    () => opening(false),
    timeouts,
    (id, text) => {
      answers[id] = cleanAnswer(id, text);
      states[id] = "ok";
    },
    (id, e, elapsedMs) => {
      states[id] = "failed";
      errors.push({ stage: "answer", memberId: id, kind: e.kind, message: e.message, raw: e.raw || undefined, elapsedMs, timeoutReason: e.timeoutReason });
    },
    signal,
    // singleAnswer "return": a reply that cleans to blank (think-only) fails as "empty", so it is never shown or counted.
    solo
      ? async (m, askOpts, onChunk) => {
        const text = await runMember(m, opening(true), timeouts, onChunk, signal, askOpts);
        if (!soloExtract(cleanAnswer(m.id, text)).prose.trim()) throw new MemberError(m.id, "empty", SOLO_EMPTY);
        return text;
      }
      : opts.singleAnswer === "return"
      ? async (m, askOpts, onChunk) => {
        const text = await runMember(m, opening(false), timeouts, onChunk, signal, askOpts, cutoff.signal);
        if (!cleanAnswer(m.id, text).trim()) throw new MemberError(m.id, "empty", "answer was empty after removing reasoning");
        return text;
      }
      : undefined,
    { log: usage },
    hasCutoff ? cutoff.signal : undefined,
  );
  } finally {
    clearTimeout(cutoffTimer);
  }
  endAnswer();
  const cutoffMembers = cutoff.signal.aborted
    ? errors.filter((e) => e.stage === "answer" && (e.timeoutReason === "cutoff" || (e.kind === "cancelled" && !signal?.aborted))).map((e) => e.memberId)
    : [];

  let okMembers = members.filter((m) => states[m.id] === "ok");
  // singleAnswer "return": fewer than two usable answers ends the run after the answer stage.
  const usableIds = usableAnswerIds({ answers });
  const skipRest = solo || (opts.singleAnswer === "return" && !signal?.aborted && usableIds.length < 2);
  let leaderboard: LeaderboardEntry[] = [];
  let finalBallots: Ballot[] = [];
  let noBallots = false;
  /** Members that replied but whose ballot did not parse: out of debate, still fit to chair. */
  const badBallots: MemberId[] = [];
  let unrankedOrder: MemberId[] = [];

  // --- Stage 2: review & rank ---
  // Ranking needs >=3 ok members: with self-exclusion, 2 members would each rank
  // a single answer (0 Borda points → a fake tie). This threshold is intentionally
  // higher than QUORUM (which gates *answering* and debate). Fix D: abort guard too.
  if (!opts.quick && !skipRest && !signal?.aborted && okMembers.length >= RANK_MIN_MEMBERS) {
    yield { type: "stage_start", stage: "rank", members: okMembers.map((m) => m.id) };
    const okAnswers: Record<MemberId, string> = {};
    for (const m of okMembers) okAnswers[m.id] = answers[m.id];

    const rankResult: RankResult = { ballots: [], failures: [] };
    const endRank = timeStage("rank");
    yield* rankMembersStream(okMembers, okAnswers, opts, prompts.rank, timeouts, rankResult, usage);
    endRank();
    // member_error events were already emitted inline; here we only record transcript state.
    for (const f of rankResult.failures) {
      states[f.memberId] = "failed";
      if (f.kind === "parse" || f.kind === "invalid" || f.kind === "empty") badBallots.push(f.memberId);
      errors.push({ stage: "rank", memberId: f.memberId, kind: f.kind, message: f.message, raw: f.raw, elapsedMs: f.elapsedMs, timeoutReason: f.timeoutReason });
    }
    // Zero valid ballots but two usable openings: skip debate/re-rank and let one chair attempt weigh them unranked.
    // `aggregate([])` would return every member at 0 points, so the fallback leaves the leaderboard empty itself.
    const usableOpenings = members.map((m) => m.id).filter((id) => answers[id]?.trim());
    if (rankResult.ballots.length === 0 && !signal?.aborted && usableOpenings.length >= 2) {
      noBallots = true;
      unrankedOrder = usableOpenings;
      yield { type: "rankings", leaderboard: [], ballots: [], fallback: "no_valid_ballots" };
    } else {
      leaderboard = aggregate(rankResult.ballots, okMembers.map((m) => m.id));
      finalBallots = rankResult.ballots;
      yield { type: "rankings", leaderboard, ballots: rankResult.ballots };
    }

    // --- Stage 3: debate (live-streaming chunks, then emit debate_round) ---
    okMembers = members.filter((m) => states[m.id] === "ok");

    // Fix I: clamp wantDebate to MAX_ROUNDS
    const rawDebate =
      typeof opts.rounds === "number" ? opts.rounds : disagreementScore(finalBallots) === "high" ? AUTO_DEBATE_ROUNDS : 0;
    const wantDebate = noBallots ? 0 : typeof opts.rounds === "number" ? Math.min(rawDebate, MAX_ROUNDS) : rawDebate;

    const ballotByReviewer = new Map(finalBallots.map((b) => [b.reviewer, b]));

    for (let round = 1; round <= wantDebate && okMembers.length >= QUORUM; round++) {
      // Fix D: abort guard before each debate round
      if (signal?.aborted) break;

      yield { type: "stage_start", stage: "debate", round, members: okMembers.map((m) => m.id) };
      const endDebate = timeStage("debate", round);
      const revised: Record<MemberId, string> = {};

      // Pre-populate revised with prior answers so failures keep the prior answer
      for (const m of okMembers) revised[m.id] = answers[m.id];

      yield* runStageConcurrently(
        "debate",
        okMembers,
        (m) => {
          const others = okMembers
            .filter((o) => o.id !== m.id)
            .map((o) => ({
              label: o.name,
              text: answers[o.id],
              // Fix E: show peer o's critique OF m (not m's critique of o)
              critique: ballotByReviewer.get(o.id)?.critiques[m.id] ?? "",
            }));
          return debatePrompt(question, answers[m.id], others);
        },
        timeouts,
        (id, raw) => {
          revised[id] = parseDebateReply(cleanAnswer(id, raw)).revised;
        },
        // Fix H: record debate-stage errors
        (id, e, elapsedMs) => {
          errors.push({ stage: "debate", memberId: id, kind: e.kind, message: e.message, raw: e.raw || undefined, elapsedMs, timeoutReason: e.timeoutReason });
        },
        signal,
        undefined,
        { log: usage, round },
      );
      endDebate();

      // Yield debate-stage error events (we need to do this via a second pass since
      // runStageConcurrently already yielded member_error events inline — but the
      // onError callback above pushes to errors for transcript. The member_error events
      // are already emitted by runStageConcurrently, so we don't double-yield them here.)

      for (const [id, text] of Object.entries(revised)) answers[id] = text;
      debateRounds.push({ ...revised });
      yield { type: "debate_round", round, answers: { ...revised } };
    }

    if (!signal?.aborted && wantDebate > 0 && okMembers.length >= RANK_MIN_MEMBERS) {
      yield { type: "stage_start", stage: "rank", members: okMembers.map((m) => m.id) };
      const okAnswers2: Record<MemberId, string> = {};
      for (const m of okMembers) okAnswers2[m.id] = answers[m.id];

      const reResult: RankResult = { ballots: [], failures: [] };
      const endReRank = timeStage("rank");
      yield* rankMembersStream(okMembers, okAnswers2, opts, prompts.rank, timeouts, reResult, usage);
      endReRank();
      for (const f of reResult.failures) {
        errors.push({ stage: "rank", memberId: f.memberId, kind: f.kind, message: f.message, raw: f.raw, elapsedMs: f.elapsedMs, timeoutReason: f.timeoutReason });
      }
      if (reResult.ballots.length) {
        leaderboard = aggregate(reResult.ballots, okMembers.map((m) => m.id));
        finalBallots = reResult.ballots;
      }
    }
  }

  const wantFindings = (mode === "review" || mode === "critique") && opts.artifactKind === "git-diff" && !!artifact;
  let findings: FindingsResult | undefined;
  let soloReview: Transcript["soloReview"];
  if (solo && states[members[0].id] === "ok") {
    const id = members[0].id;
    const ex = soloExtract(answers[id]);
    answers[id] = ex.prose;
    soloReview = { memberId: id, text: ex.prose };
    findings = ex.findings ? validateFindings(ex.findings, parseUnifiedDiff(findingsSource!)) : { items: [], dropped: [], parseError: ex.parseError };
  }

  // Fix D: abort guard before chairman stage
  if (!signal?.aborted && !skipRest) {
    yield { type: "stage_start", stage: "chairman" };
  }

  const orderForPrompt =
    noBallots
      ? unrankedOrder
      : leaderboard.length > 0
      ? leaderboard.map((e) => e.memberId)
      : members.filter((m) => states[m.id] === "ok").map((m) => m.id);

  const dissent = buildDissentContext(finalBallots, orderForPrompt);
  const anonView = buildAnonCouncilView(orderForPrompt, answers, dissent);

  let verdict: string | null = null;
  let chairmanId: MemberId | null = null;
  let verdictSections: Partial<VerdictSections> | undefined;
  let chairmanRaw: string | undefined;
  let quickChairError: string | undefined;
  let chairError: string | undefined;
  let chairTried = false;
  const evidenceIds = mode === "decide" ? opts.evidenceReportIds : undefined;
  let evidenceAssessment: EvidenceAssessmentResult | undefined;

  // Fix D: only attempt chairman if not aborted
  if (!signal?.aborted && !skipRest) {
    const endChair = timeStage("chairman");
    // Fallback: every usable opening may chair, even a member whose ballot failed.
    const triedStates: Record<MemberId, MemberState> = noBallots
      ? Object.fromEntries(members.map((m) => [m.id, unrankedOrder.includes(m.id) ? "ok" : "failed"]))
      : { ...states, ...Object.fromEntries((finalBallots.length ? badBallots.filter((id) => answers[id]?.trim()) : []).map((id) => [id, "ok" as const])) };
    const oneAttempt = opts.quick || noBallots;
    for (let attempt = 0; attempt < (oneAttempt ? 1 : members.length + 1); attempt++) {
      const chair = oneAttempt
        ? selectQuickChairman(opts.chairman, triedStates, members.map((m) => m.id))
        : selectChairman(opts.chairman, leaderboard, triedStates, defaultChairman);
      if (!chair) break;
      chairTried = true;
      const member = members.find((m) => m.id === chair)!;
      const start = Date.now();
      yield { type: "member_start", stage: "chairman", memberId: chair, ...resolveTimeouts(timeouts) };
      try {
        verdict = yield* runMemberStreaming(
          member,
          prompts.chairman(question, anonView, artifact, wantFindings ? "git-diff" : undefined, opts.quick, leaderboard.length === 0, evidenceIds),
          timeouts,
          (text) => ({ type: "member_chunk", stage: "chairman", memberId: chair, text }),
          signal,
          usage.askOpts("chairman", undefined, chair),
        );
        usage.finish("chairman", undefined, chair, Date.now() - start, true);
        chairmanId = chair;
        let found: FindingsResult | undefined;
        if (wantFindings) {
          chairmanRaw = verdict;
          const ex = extractFindings(verdict);
          verdict = ex.prose;
          if (!verdict.trim()) {
            // A findings-only reply has no verdict; no fallback chair (findings never cost an extra call).
            const message = "chairman returned only a findings block, no verdict";
            verdict = null;
            errors.push({ stage: "chairman", memberId: chair, kind: "empty", message });
            yield { type: "member_error", stage: "chairman", memberId: chair, kind: "empty", message };
            chairmanId = null;
            chairError = message;
            break;
          }
          found = ex.findings
            ? validateFindings(ex.findings, parseUnifiedDiff(findingsSource!))
            : { items: [], dropped: [], parseError: ex.parseError };
          findings = found;
        }
        if (evidenceIds) {
          chairmanRaw = verdict;
          const ex = extractEvidenceAssessment(verdict, evidenceIds);
          verdict = ex.prose;
          evidenceAssessment = ex.result;
        }
        const sections = mode === "decide" ? parseDecideSections(verdict) : parseVerdictSections(verdict);
        if (mode === "decide") verdictSections = sections;
        else if (sections.contention || sections.dissent) {
          verdictSections = { contention: sections.contention, dissent: sections.dissent };
        }
        yield { type: "chairman_verdict", memberId: chair, text: verdict, sections, ...(found ? { findings: found } : {}), ...(evidenceAssessment ? { evidenceAssessment } : {}) };
        break;
      } catch (err) {
        const e = err as MemberError;
        const elapsedMs = Date.now() - start;
        usage.finish("chairman", undefined, chair, elapsedMs, false);
        errors.push({ stage: "chairman", memberId: chair, kind: e.kind, message: e.message, raw: e.raw || undefined, elapsedMs, timeoutReason: e.timeoutReason });
        yield { type: "member_error", stage: "chairman", memberId: chair, kind: e.kind, message: e.message, raw: e.raw || undefined, elapsedMs, timeoutReason: e.timeoutReason };
        triedStates[chair] = "failed"; // exclude and fall back
        if (opts.quick) quickChairError = `quick chairman failed: ${e.message}`;
        if (signal?.aborted) break; // no fallback chair after a cancel
      }
    }
    endChair();
  }

  // Fix C: set transcript.error when verdict is null
  let transcriptError: string | undefined;
  const singleMemberAnswer =
    !solo && skipRest && usableIds.length === 1 ? { memberId: usableIds[0], text: answers[usableIds[0]] } : undefined;
  if (solo && !soloReview) {
    transcriptError = signal?.aborted ? CANCELLED_ERROR : errors[0]?.message ?? "no review from the reviewer";
  } else if (verdict === null && !singleMemberAnswer && !soloReview) {
    transcriptError = signal?.aborted ? CANCELLED_ERROR : quickChairError ?? chairError
      ?? (usableIds.length === 0 ? "no usable answers from any member"
        : chairTried ? "every chairman attempt failed" : "no member was left to chair (all failed a later stage)");
  }

  // An evidence run with no chair verdict still says why it has no assessment.
  if (evidenceIds && verdict === null && !signal?.aborted) {
    evidenceAssessment = { ok: false, reason: singleMemberAnswer ? "only one member answered; no council verdict to assess" : transcriptError ?? "no council verdict" };
  }

  const outcome: RunOutcome = soloReview
    ? "solo_review"
    : signal?.aborted && verdict === null
    ? "cancelled"
    : solo
    ? "failed"
    : verdict !== null
      ? "council_verdict"
      : singleMemberAnswer
        ? "single_member_answer"
        : usableIds.length > 0
          ? "no_verdict"
          : "failed";

  const transcript: Transcript = {
    runId,
    question,
    answers,
    states,
    leaderboard,
    debateRounds,
    chairmanId,
    verdict,
    ...(verdictSections !== undefined ? { verdictSections } : {}),
    errors,
    ...(transcriptError !== undefined ? { error: transcriptError } : {}),
    ...(opts.quick ? { quick: true as const } : {}),
    ...(noBallots && outcome !== "cancelled" ? { rankingFallback: "no_valid_ballots" as const } : {}),
    ...(verdict !== null ? { chairInputMemberIds: orderForPrompt.filter((id) => answers[id]?.trim()) } : {}),
    ...(cutoffMembers.length > 0 ? { cutoffMembers } : {}),
    outcome,
    ...(singleMemberAnswer ? { singleMemberAnswer } : {}),
    ...(soloReview ? { soloReview } : {}),
    usage: usage.entries,
    stageTimings,
    ...(findings !== undefined ? { findings, chairmanRaw } : {}),
    ...(wantFindings ? { findingsResultStatus: classifyFindingsResult(findings) } : {}),
    ...(evidenceAssessment ? { evidenceAssessment, chairmanRaw } : {}),
  };
  yield { type: "done", transcript };
}

async function rankWithRepair(
  reviewer: CouncilMember,
  opts: CouncilOptions,
  view: ReturnType<typeof buildBallotView>,
  rankFn: (question: string, view: ReturnType<typeof buildBallotView>, artifact?: string) => string,
  timeouts: MemberTimeouts,
  externalSignal?: AbortSignal,
  usageOpts?: AskOptions,
  onRetry?: (reason: string) => void,
): Promise<RankOutcome> {
  let lastOutput = "";
  let lastError = "";
  let lastRaw = "";
  let repair = false;
  let retryReason = "";
  for (let attempt = 0; attempt < BALLOT_ATTEMPTS; attempt++) {
    if (attempt > 0 && externalSignal?.aborted) return { error: { kind: "cancelled", message: "cancelled", raw: lastRaw || undefined } };
    if (attempt > 0) onRetry?.(retryReason);
    const effectiveQuestion = opts.question ?? "";
    const prompt = repair
      ? repairRankPrompt(effectiveQuestion, view, lastOutput, lastError)
      : rankFn(effectiveQuestion, view, opts.artifact);
    // First attempt asks the CLI to enforce the ballot schema; the retry runs without it,
    // so a CLI whose structured-output mode misbehaves degrades to the plain-prompt path.
    const askOpts = attempt === 0 ? { ...usageOpts, jsonSchema: rankingSchema(view.labels.map((l) => l.label)) } : usageOpts;
    try {
      const raw = await runMember(reviewer, prompt, timeouts, undefined, externalSignal, askOpts);
      lastOutput = raw;
      return { ballot: parseRanking(reviewer.id, raw, view.labelToMember), raw };
    } catch (err) {
      if (!(err instanceof MemberError)) throw err;
      lastRaw = err.raw || lastRaw;
      retryReason = `${err.kind}: ${err.message}`.slice(0, 300);
      if (attempt === 0 && (err.kind === "parse" || err.kind === "invalid")) {
        lastOutput = err.raw || lastOutput;
        lastError = err.message;
        repair = true;
        continue;
      }
      if (attempt === 0 && (err.kind === "exit" || err.kind === "empty")) continue; // plain retry
      return { error: { kind: err.kind, message: err.message, raw: lastRaw || undefined, timeoutReason: err.timeoutReason } };
    }
  }
  return { error: { kind: "invalid", message: lastError || "ranking invalid after retry", raw: lastRaw || undefined } };
}
