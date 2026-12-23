import { describe, it, expect } from "vitest";
import { reviewCallBudget, runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { MAX_ROUNDS } from "../src/config.js";
import { CouncilMember, MemberError, RoundsSetting } from "../src/types.js";

const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " const a = 1;", "+const risky = eval(x);", " export {};", ""].join("\n");
const FINDINGS = "```json\n" + JSON.stringify({ findings: [] }) + "\n```";

type Stage = "answer" | "initialRank" | "debate" | "rerank" | "chairman";
type Opts = {
  ids: string[];
  rounds: RoundsSetting;
  quick?: boolean;
  soloReview?: boolean;
  forceRetry?: boolean; // first ballot of every reviewer in every rank pass fails (parse -> repair, exit -> plain retry)
  badBallots?: boolean; // every ballot attempt fails
  chairFails?: boolean;
  disagree?: "high" | "low";
};

/** Runs a review and counts `ask()` entries, classified by stage from the prompt received. */
async function counted(o: Opts) {
  const by: Record<Stage, number> = { answer: 0, initialRank: 0, debate: 0, rerank: 0, chairman: 0 };
  let debateSeen = 0;
  const firstDone = new Set<string>();
  const members: CouncilMember[] = o.ids.map((id, idx) =>
    mockMember({
      id,
      respond: (p) => {
        const isChair = p.includes("You are the chairman") || p.includes("council chairman");
        const isRepair = p.startsWith("Your previous ranking response was REJECTED");
        const isRank = !isChair && !isRepair && p.includes('"ranking"');
        const isDebate = p.includes('"rebuttal"');
        if (isChair) {
          by.chairman++;
          if (o.chairFails) throw new MemberError(id, "exit", "chair boom");
          return `VERDICT by ${id}\n\n${FINDINGS}`;
        }
        if (isDebate) {
          by.debate++;
          debateSeen++;
          return JSON.stringify({ rebuttal: "r", revised: `answer from ${id}` });
        }
        if (isRepair || isRank) {
          by[debateSeen > 0 ? "rerank" : "initialRank"]++;
          if (o.badBallots) return "not json at all";
          const pass = `${id}:${debateSeen > 0}`;
          const pick = (labelOrder: string[], whom: (l: string) => string) => {
            const mine = o.ids.indexOf(id);
            const first = o.disagree === "high" ? o.ids[(mine + 1) % o.ids.length] : [...o.ids].sort().find((x) => x !== id)!;
            const rank = (m: string) => (m === first ? -1 : o.ids.indexOf(m));
            const order = [...labelOrder].sort((a, b) => rank(whom(a)) - rank(whom(b)));
            return order;
          };
          if (isRepair) {
            const order = /order=([A-J,]+)/.exec(p)![1].split(",");
            return JSON.stringify({ ranking: order, critiques: Object.fromEntries(order.map((l) => [l, "ok"])) });
          }
          const whomMap = new Map([...p.matchAll(/### Response ([A-J])\n.*answer from (\S+)/g)].map((m) => [m[1], m[2]]));
          const labels = [...whomMap.keys()];
          const order = pick(labels, (l) => whomMap.get(l)!);
          if (o.forceRetry && !firstDone.has(pass)) {
            firstDone.add(pass);
            if (idx % 2 === 1) throw new MemberError(id, "exit", "ballot boom"); // plain retry, same prompt
            return `NOT JSON order=${order.join(",")}`; // parse error -> repair, which reads the order back
          }
          return JSON.stringify({ ranking: order, critiques: Object.fromEntries(order.map((l) => [l, "ok"])) });
        }
        by.answer++;
        return `answer from ${id}`;
      },
    }),
  );
  for await (const _ of runCouncil({
    question: "Q?", members, rounds: o.rounds, chairman: { mode: "fixed", id: o.ids[0] }, timeoutMs: 1000,
    mode: "review", artifactKind: "git-diff", artifact: PATCH, singleAnswer: "return",
    ...(o.quick ? { quick: true } : {}), ...(o.soloReview ? { soloReview: true } : {}),
  } as any)) void _;
  const total = Object.values(by).reduce((a, b) => a + b, 0);
  const budget = reviewCallBudget({ memberIds: o.ids, quick: !!o.quick, rounds: o.rounds })!;
  return { by, total, budget };
}

const abc = ["a", "b", "c"];

describe("reviewCallBudget estimator", () => {
  it("three members, two rounds", () => {
    expect(reviewCallBudget({ memberIds: abc, quick: false, rounds: 2 })).toEqual({
      shape: "full", rounds: 2,
      callBudget: { maxCalls: 24, maxDebateRounds: 2, byStage: { answer: 3, initialRank: 6, debate: 6, rerank: 6, chairman: 3 } },
    });
  });
  it("empty roster is null; duplicates collapse", () => {
    expect(reviewCallBudget({ memberIds: [], quick: false, rounds: "auto" })).toBeNull();
    const r = reviewCallBudget({ memberIds: ["a", "a", "b"], quick: false, rounds: "auto" })!;
    expect(r.callBudget.maxCalls).toBe(4);
    expect(r.rounds).toBe(0);
  });
  it("rounds above MAX_ROUNDS clamp", () => {
    expect(MAX_ROUNDS).toBe(5);
    expect(reviewCallBudget({ memberIds: abc, quick: false, rounds: 9 })!.callBudget.maxCalls).toBe(33);
  });
});

describe("reviewCallBudget against counted stub calls", () => {
  const eq = (r: Awaited<ReturnType<typeof counted>>) => {
    expect(r.by).toEqual(r.budget.callBudget.byStage);
    expect(r.total).toBe(r.budget.callBudget.maxCalls);
  };
  it("rounds 0, every first ballot retried, chair fails through the roster", async () => {
    const r = await counted({ ids: abc, rounds: 0, forceRetry: true, chairFails: true });
    expect(r.total).toBe(12);
    expect(r.by).toEqual({ answer: 3, initialRank: 6, debate: 0, rerank: 0, chairman: 3 });
    eq(r);
  });
  it("auto, high disagreement, forced retries in both rank passes", async () => {
    const r = await counted({ ids: abc, rounds: "auto", forceRetry: true, chairFails: true, disagree: "high" });
    expect(r.total).toBe(21);
    expect(r.by).toEqual({ answer: 3, initialRank: 6, debate: 3, rerank: 6, chairman: 3 });
    eq(r);
  });
  it("MAX_ROUNDS rounds, same forcing", async () => {
    const r = await counted({ ids: abc, rounds: MAX_ROUNDS, forceRetry: true, chairFails: true, disagree: "high" });
    expect(r.total).toBe(33);
    expect(r.by).toEqual({ answer: 3, initialRank: 6, debate: 15, rerank: 6, chairman: 3 });
    eq(r);
  });
  it("unsupported numeric rounds normalize like the dispatch loop", async () => {
    for (const rounds of [-1, Number.NaN, 1.5, Infinity]) {
      const r = await counted({ ids: abc, rounds, forceRetry: true, chairFails: true, disagree: "high" });
      eq(r);
    }
    // 0.5: no debate round but a re-rank (the stub files it under initialRank), so only the total is comparable.
    const half = await counted({ ids: abc, rounds: 0.5, forceRetry: true, chairFails: true });
    expect(half.total).toBe(15);
    expect(half.total).toBeLessThanOrEqual(half.budget.callBudget.maxCalls);
    const neg = await counted({ ids: abc, rounds: -1, forceRetry: true, chairFails: true });
    expect(neg.total).toBe(12);
  });
  it("auto, low disagreement, good ballots", async () => {
    const r = await counted({ ids: abc, rounds: "auto", disagree: "low" });
    expect(r.total).toBe(7);
    expect(r.by).toEqual({ answer: 3, initialRank: 3, debate: 0, rerank: 0, chairman: 1 });
    for (const k of Object.keys(r.by) as Stage[]) expect(r.by[k]).toBeLessThanOrEqual(r.budget.callBudget.byStage[k]);
  });
  it("all initial ballots fail both attempts: one chair attempt", async () => {
    const r = await counted({ ids: abc, rounds: 2, badBallots: true, chairFails: true });
    expect(r.total).toBe(10);
    expect(r.by).toEqual({ answer: 3, initialRank: 6, debate: 0, rerank: 0, chairman: 1 });
    for (const k of Object.keys(r.by) as Stage[]) expect(r.by[k]).toBeLessThanOrEqual(r.budget.callBudget.byStage[k]);
  });
  it("one member, solo review", async () => {
    const r = await counted({ ids: ["a"], rounds: "auto", soloReview: true });
    expect(r.total).toBe(1);
    eq(r);
  });
  it("quick, three members, chair fails: no fallback", async () => {
    const r = await counted({ ids: abc, rounds: 2, quick: true, chairFails: true });
    expect(r.total).toBe(4);
    eq(r);
  });
  it("two members, full, chair fails on each", async () => {
    const r = await counted({ ids: ["a", "b"], rounds: "auto", chairFails: true });
    expect(r.total).toBe(4);
    eq(r);
  });
});
