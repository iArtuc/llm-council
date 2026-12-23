import { fisherYates, LABELS } from "./anonymize.js";
import { runCouncil } from "./council.js";
import { runMember } from "./member-run.js";
import { clip } from "./prompts.js";
import { extractJson } from "./ranking.js";
import { parseDecideSections, parseVerdictSections } from "./dissent.js";
import { stripThink } from "./think.js";
import { ANSWER_CLIP_CHARS, MAX_EVAL_FIELD_CHARS, MAX_EVAL_QUESTIONS, MAX_QUESTION_CHARS } from "./config.js";
import { ChairmanSetting, CouncilMember, CouncilMode, MemberId, MemberUsage, RoundsSetting, Transcript } from "./types.js";

/** Question ids are short slugs (same character rule as runIds). */
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** One eval question. Only ask/decide: critique/review need an artifact, which evals don't carry. */
export interface EvalQuestion {
  id: string;
  question: string;
  mode?: "ask" | "decide";
  /** A known-good answer the judge compares against. */
  reference?: string;
  /** What a good answer must do, for the judge. */
  rubric?: string;
}

export interface UsageTotals extends MemberUsage {
  calls: number;
  elapsedMs: number;
}

export interface EvalQuestionResult {
  id: string;
  question: string;
  mode: CouncilMode;
  verdict: string | null;
  /** Each member's opening (answer-stage) answer: the single-model baseline, same prompt. */
  singles: Record<MemberId, string>;
  /** Share of rank ballots whose first pick was the most-picked answer (null when no ranking ran). */
  agreement: number | null;
  /** Judge score 1–10 keyed by "council" or member id; absent when there was no judge or it failed. */
  scores?: Record<string, number>;
  judgeError?: string;
  /** Contestants that produced no answer: member ids that failed the answer stage, and "council" when there was no verdict. */
  failed: string[];
  transcript: Transcript;
  judgeUsage?: UsageTotals;
}

export interface EvalSummary {
  questions: number;
  /** Mean judge score over the questions where that contestant was scored; read it with scoredCount and failures. */
  meanScore: Record<string, number>;
  scoredCount: Record<string, number>;
  /** Questions where that contestant produced no answer (absent = none). */
  failures: Record<string, number>;
  /** A council failure counts as a loss when any single member answered. */
  councilVsBestSingle: { win: number; tie: number; loss: number };
  meanAgreement: number | null;
  cost: {
    /** Every council call (answer + rank + debate + chairman) across all questions. */
    council: UsageTotals;
    /** Each member's answer-stage calls only: what asking that model alone would have cost. */
    singles: Record<MemberId, UsageTotals>;
    judge: UsageTotals;
  };
}

export interface EvalResult {
  judgeId?: MemberId;
  cancelled?: boolean;
  questions: EvalQuestionResult[];
  summary: EvalSummary;
}

export interface EvalOptions {
  questions: EvalQuestion[];
  members: CouncilMember[];
  /** Grades the council verdict and each single answer, blind. Omit to skip scoring. */
  judge?: CouncilMember;
  rounds: RoundsSetting;
  chairman: ChairmanSetting;
  timeoutMs: number;
  signal?: AbortSignal;
  shuffle?: <T>(items: T[]) => T[];
  onProgress?: (message: string) => void;
}

export function parseEvalQuestions(raw: unknown): EvalQuestion[] {
  if (!Array.isArray(raw)) throw new Error("eval questions must be a JSON array");
  if (raw.length === 0) throw new Error("eval questions: need at least one question");
  if (raw.length > MAX_EVAL_QUESTIONS) throw new Error(`eval questions: at most ${MAX_EVAL_QUESTIONS} questions (got ${raw.length})`);
  const seen = new Set<string>();
  return raw.map((q: any, i) => {
    const where = `eval question #${i + 1}`;
    if (!q || typeof q !== "object") throw new Error(`${where}: must be an object`);
    if (typeof q.id !== "string" || !ID_RE.test(q.id) || q.id === "." || q.id === "..") throw new Error(`${where}: id must match [A-Za-z0-9._-]{1,64}`);
    if (seen.has(q.id)) throw new Error(`${where}: duplicate id ${q.id}`);
    seen.add(q.id);
    if (typeof q.question !== "string" || !q.question.trim()) throw new Error(`${where}: question must be a non-empty string`);
    if (q.question.length > MAX_QUESTION_CHARS) throw new Error(`${where}: question exceeds ${MAX_QUESTION_CHARS} chars`);
    if (q.mode !== undefined && q.mode !== "ask" && q.mode !== "decide") throw new Error(`${where}: mode must be ask or decide`);
    for (const k of ["reference", "rubric"] as const) {
      if (q[k] !== undefined && typeof q[k] !== "string") throw new Error(`${where}: ${k} must be a string`);
      if (q[k]?.length > MAX_EVAL_FIELD_CHARS) throw new Error(`${where}: ${k} exceeds ${MAX_EVAL_FIELD_CHARS} chars`);
    }
    return {
      id: q.id, question: q.question,
      ...(q.mode ? { mode: q.mode } : {}),
      ...(q.reference ? { reference: q.reference } : {}),
      ...(q.rubric ? { rubric: q.rubric } : {}),
    };
  });
}

export function judgePrompt(question: string, candidates: Array<{ label: string; text: string }>, reference?: string, rubric?: string): string {
  return [
    `You are grading anonymized answers to a question. Score each one from 1 (wrong or useless) to 10 (correct, complete, well-argued).`,
    `Judge only correctness and usefulness, not length or style.`,
    ``,
    `QUESTION:\n${question}`,
    ...(reference ? [``, `REFERENCE ANSWER:\n${reference}`] : []),
    ...(rubric ? [``, `RUBRIC:\n${rubric}`] : []),
    ``,
    candidates.map((c) => `### Candidate ${c.label}\n${clip(c.text, ANSWER_CLIP_CHARS)}`).join("\n\n"),
    ``,
    `Respond with ONLY a JSON object: {"scores": {${candidates.map((c) => `"${c.label}": <1-10>`).join(", ")}}}`,
  ].join("\n");
}

function judgeSchema(labels: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      scores: {
        type: "object",
        properties: Object.fromEntries(labels.map((l) => [l, { type: "number" }])),
        required: labels,
        additionalProperties: false,
      },
    },
    required: ["scores"],
    additionalProperties: false,
  };
}

const zero = (): UsageTotals => ({ calls: 0, elapsedMs: 0 });

function add(t: UsageTotals, u: MemberUsage & { elapsedMs: number; calls?: number }): void {
  t.calls += u.calls ?? 1;
  t.elapsedMs += u.elapsedMs;
  for (const k of ["inputTokens", "outputTokens", "costUsd"] as const) {
    if (u[k] !== undefined) t[k] = (t[k] ?? 0) + u[k]!;
  }
}

async function judgeOne(
  judge: CouncilMember, q: EvalQuestion, candidates: Array<{ key: string; text: string }>,
  shuffle: <T>(items: T[]) => T[], timeoutMs: number, signal?: AbortSignal,
): Promise<{ scores?: Record<string, number>; error?: string; usage: UsageTotals }> {
  const order = shuffle(candidates).map((c, i) => ({ ...c, label: LABELS[i] }));
  const labels = order.map((c) => c.label);
  const usage = zero();
  let reported: MemberUsage = {};
  const t0 = Date.now();
  try {
    const raw = await runMember(
      judge, judgePrompt(q.question, order, q.reference, q.rubric), { hardCeilingMs: timeoutMs }, undefined, signal,
      { jsonSchema: judgeSchema(labels), onUsage: (u) => { reported = u; } },
    );
    const obj = extractJson(raw) as { scores?: Record<string, unknown> };
    const scores: Record<string, number> = {};
    for (const c of order) {
      const s = obj?.scores?.[c.label];
      if (typeof s !== "number" || !(s >= 1 && s <= 10)) throw new Error(`judge gave no valid score for candidate ${c.label}`);
      scores[c.key] = s;
    }
    return { scores, usage };
  } catch (e) {
    return { error: (e as Error).message, usage };
  } finally {
    add(usage, { ...reported, elapsedMs: Date.now() - t0 });
  }
}

function agreementOf(t: Transcript): number | null {
  const firsts = t.leaderboard.map((e) => e.firstPlaceVotes);
  const total = firsts.reduce((a, b) => a + b, 0);
  return total ? Math.max(...firsts) / total : null;
}

/** Run every question through the council (whose answer stage doubles as the single-model
 *  baseline, so no extra calls), optionally grade blind with a judge, and summarize. */
export async function runEval(opts: EvalOptions): Promise<EvalResult> {
  const shuffle = opts.shuffle ?? fisherYates;
  const results: EvalQuestionResult[] = [];
  let cancelled = false;
  for (const [i, q] of opts.questions.entries()) {
    if (opts.signal?.aborted) { cancelled = true; break; }
    opts.onProgress?.(`[${i + 1}/${opts.questions.length}] ${q.id}: council…`);
    const singles: Record<MemberId, string> = {};
    let transcript: Transcript | undefined;
    for await (const e of runCouncil({
      question: q.question, mode: q.mode ?? "ask", members: opts.members, rounds: opts.rounds,
      chairman: opts.chairman, timeoutMs: opts.timeoutMs, signal: opts.signal, shuffle,
    })) {
      if (e.type === "member_answer" && e.stage === "answer") singles[e.memberId] = stripThink(e.text);
      if (e.type === "done") transcript = e.transcript;
    }
    if (opts.signal?.aborted) { cancelled = true; break; }
    const t = transcript!;
    const r: EvalQuestionResult = {
      id: q.id, question: q.question, mode: q.mode ?? "ask", verdict: t.verdict, singles,
      agreement: agreementOf(t), transcript: t,
      failed: [...opts.members.map((m) => m.id).filter((id) => !(id in singles)), ...(t.verdict ? [] : ["council"])],
    };
    if (opts.judge && t.verdict) {
      opts.onProgress?.(`[${i + 1}/${opts.questions.length}] ${q.id}: judging…`);
      // Only the verdict body: decide-mode "## Points of contention / ## Dissent" headings would mark the council.
      const candidates = [{ key: "council", text: (q.mode === "decide" ? parseDecideSections : parseVerdictSections)(t.verdict).verdict }, ...Object.entries(singles).map(([key, text]) => ({ key, text }))];
      const j = await judgeOne(opts.judge, q, candidates, shuffle, opts.timeoutMs, opts.signal);
      if (j.scores) r.scores = j.scores;
      if (j.error) r.judgeError = j.error;
      r.judgeUsage = j.usage;
    } else if (opts.judge) {
      r.judgeError = "council produced no verdict";
    }
    results.push(r);
  }
  if (opts.signal?.aborted) cancelled = true; // an abort during the last judge call
  return {
    ...(opts.judge ? { judgeId: opts.judge.id } : {}),
    ...(cancelled ? { cancelled } : {}),
    questions: results,
    summary: summarizeEval(results),
  };
}

export function summarizeEval(results: EvalQuestionResult[]): EvalSummary {
  const sums: Record<string, { total: number; n: number }> = {};
  const vs = { win: 0, tie: 0, loss: 0 };
  const council = zero(), judge = zero();
  const singles: Record<MemberId, UsageTotals> = {};
  const agreements: number[] = [];
  const failures: Record<string, number> = {};
  for (const r of results) {
    if (r.agreement !== null) agreements.push(r.agreement);
    for (const k of r.failed) failures[k] = (failures[k] ?? 0) + 1;
    if (r.verdict === null && Object.keys(r.singles).length) vs.loss++;
    if (r.scores) {
      for (const [k, s] of Object.entries(r.scores)) {
        sums[k] ??= { total: 0, n: 0 };
        sums[k].total += s;
        sums[k].n++;
      }
      const singleScores = Object.entries(r.scores).filter(([k]) => k !== "council").map(([, s]) => s);
      if (singleScores.length && r.scores.council !== undefined) {
        const best = Math.max(...singleScores);
        vs[r.scores.council > best ? "win" : r.scores.council === best ? "tie" : "loss"]++;
      }
    }
    for (const u of r.transcript.usage ?? []) {
      add(council, u);
      if (u.stage === "answer") add((singles[u.memberId] ??= zero()), u);
    }
    if (r.judgeUsage) add(judge, r.judgeUsage);
  }
  return {
    questions: results.length,
    meanScore: Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, v.total / v.n])),
    scoredCount: Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, v.n])),
    failures,
    councilVsBestSingle: vs,
    meanAgreement: agreements.length ? agreements.reduce((a, b) => a + b, 0) / agreements.length : null,
    cost: { council, singles, judge },
  };
}

function fmtTotals(t: UsageTotals): string {
  const bits = [`${t.calls} calls`, `${(t.elapsedMs / 1000).toFixed(0)}s member time`];
  if (t.inputTokens !== undefined || t.outputTokens !== undefined) bits.push(`${t.inputTokens ?? 0} in / ${t.outputTokens ?? 0} out tokens`);
  if (t.costUsd !== undefined) bits.push(`≈$${t.costUsd.toFixed(2)}`);
  return bits.join(" · ");
}

export function renderEvalMarkdown(res: EvalResult): string {
  const s = res.summary;
  const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
  const lines = [
    `# Council eval`,
    ``,
    ...(res.cancelled ? [`> **Incomplete:** cancelled before the question set finished; only the ${s.questions} completed question(s) below are included.`, ``] : []),
    `- questions: ${s.questions}${res.cancelled ? " (cancelled early)" : ""}`,
    `- judge: ${res.judgeId ?? "no judge (scores skipped)"}`,
    `- mean reviewer agreement on the top answer: ${pct(s.meanAgreement)}`,
  ];
  if (res.judgeId) {
    const v = s.councilVsBestSingle;
    lines.push(`- council vs best single: ${v.win} win / ${v.tie} tie / ${v.loss} loss`);
    lines.push(``, `## Mean judge score (1–10)`, ``);
    for (const [k, m] of Object.entries(s.meanScore).sort((a, b) => b[1] - a[1])) {
      const failed = s.failures[k] ? ` · ${s.failures[k]} failed` : "";
      lines.push(`- ${k}: ${m.toFixed(2)} (scored ${s.scoredCount[k]}/${s.questions}${failed})`);
    }
    for (const [k, n] of Object.entries(s.failures)) if (!(k in s.meanScore)) lines.push(`- ${k}: no score (${n} failed)`);
    lines.push(
      ``, `A mean covers only the questions where that answer was scored (n/total): failed answers and judge errors are left out, so compare failure counts too. A council failure counts as a loss above.`,
      `The judge sees every answer anonymized and shuffled, but it may still favour its own model's style.`,
    );
  }
  lines.push(``, `## Cost / time`, ``, `- council (all stages): ${fmtTotals(s.cost.council)}`);
  for (const [id, t] of Object.entries(s.cost.singles)) lines.push(`- ${id} alone: ${fmtTotals(t)}`);
  if (res.judgeId) lines.push(`- judge: ${fmtTotals(s.cost.judge)}`);
  lines.push(``, `## Per question`, ``, `| id | agreement | council | best single | judge note | failed |`, `|---|---|---|---|---|---|`);
  for (const r of res.questions) {
    const singles = Object.entries(r.scores ?? {}).filter(([k]) => k !== "council").sort((a, b) => b[1] - a[1]);
    const best = singles[0] ? `${singles[0][0]} ${singles[0][1]}` : "—";
    lines.push(`| ${r.id} | ${pct(r.agreement)} | ${r.scores?.council ?? "—"} | ${best} | ${(r.judgeError ?? "").replace(/\|/g, "/").replace(/\s+/g, " ")} | ${r.failed.join(", ")} |`);
  }
  return lines.join("\n") + "\n";
}
