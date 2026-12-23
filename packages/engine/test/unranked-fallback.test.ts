import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { UNRANKED_NOTE } from "../src/outcome.js";
import { CouncilEvent, CouncilMember, MemberError } from "../src/types.js";

const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " const a = 1;", "+const risky = eval(x);", " export {};", ""].join("\n");
const good = { path: "src/a.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "const risky = eval(x);", impact: "rce" };
const block = (o: unknown) => "```json\n" + JSON.stringify(o) + "\n```";

interface Calls { all: Array<{ id: string; kind: string; prompt: string }> }
type Spec = {
  answer?: "ok" | "fail" | "think";
  rank?: "bad" | "good" | "repairGood";
  chair?: string | "throw";
  onRank?: () => void;
  reasoning?: boolean;
};

function member(calls: Calls, id: string, s: Spec = {}): CouncilMember {
  const labelsOf = (p: string) => {
    const only = p.match(/using ONLY these labels: ([A-J, ]+)/);
    return only ? only[1].split(", ") : [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
  };
  const valid = (p: string) => { const l = labelsOf(p); return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) }); };
  const m = mockMember({
    id,
    respond: (p) => {
      const isChair = p.includes("You are the chairman") || p.includes("council chairman");
      const isRepair = p.startsWith("Your previous ranking response was REJECTED");
      const isRank = !isChair && !isRepair && p.includes('"ranking"');
      const isDebate = p.includes('"rebuttal"');
      calls.all.push({ id, kind: isChair ? "chair" : isRepair ? "repair" : isRank ? "rank" : isDebate ? "debate" : "answer", prompt: p });
      if (isChair) {
        if (s.chair === "throw") throw new MemberError(id, "exit", "chair boom");
        return s.chair ?? `VERDICT by ${id}\n\n${block({ findings: [good, { ...good, line: 99 }] })}`;
      }
      if (isRepair || isRank) {
        s.onRank?.();
        if (s.rank === "good" || (s.rank === "repairGood" && isRepair)) return valid(p);
        return "not json at all";
      }
      if (isDebate) return JSON.stringify({ rebuttal: "r", revised: "rev" });
      if (s.answer === "fail") throw new MemberError(id, "exit", "answer boom");
      if (s.answer === "think") return "<think>x</think>";
      return `opening by ${id}`;
    },
  });
  return s.reasoning ? { ...m, reasoning: true } : m;
}

async function run(members: CouncilMember[], extra: Record<string, unknown> = {}) {
  const events: CouncilEvent[] = [];
  for await (const e of runCouncil({
    question: "Q?", members, rounds: 2, chairman: { mode: "fixed", id: members[0].id }, timeoutMs: 1000,
    mode: "review", artifactKind: "git-diff", artifact: PATCH, singleAnswer: "return", ...extra,
  } as any)) events.push(e);
  const t = (events.find((e) => e.type === "done") as any).transcript;
  const stages = events.filter((e) => e.type === "stage_start").map((e: any) => e.stage);
  return { events, t, stages };
}
const newCalls = (): Calls => ({ all: [] });
const chairCalls = (c: Calls) => c.all.filter((x) => x.kind === "chair");

describe("two members (never ranked)", () => {
  for (const quick of [false, true]) it(`the chair is not told of a ranking, critiques or low disagreement (quick=${quick})`, async () => {
    const c = newCalls();
    const { t } = await run([member(c, "claude"), member(c, "codex")], { quick });
    const p = chairCalls(c)[0].prompt;
    expect(p).toContain("roster order, unranked");
    expect(p).toContain("grounded in the responses themselves");
    expect(p).toContain("DISAGREEMENT: unknown — no rankings were available");
    expect(p).not.toMatch(/best-first|peer critiques above/);
    expect(t.rankingFallback).toBeUndefined(); // skipping the stage is not the failed-ballots fallback
  });
});

describe("unranked fallback", () => {
  it("primary repro: all ballots fail, ten calls, one chair attempt", async () => {
    const c = newCalls();
    const { events, t, stages } = await run([member(c, "claude"), member(c, "codex"), member(c, "gemini")], { chairman: { mode: "fixed", id: "codex" } });
    expect(c.all).toHaveLength(10);
    expect(stages).not.toContain("debate");
    const rk = events.filter((e) => e.type === "rankings") as any[];
    expect(rk).toHaveLength(1);
    expect(rk[0].fallback).toBe("no_valid_ballots");
    expect(rk[0].leaderboard).toEqual([]);
    const chairs = chairCalls(c);
    expect(chairs).toHaveLength(1);
    expect(chairs[0].id).toBe("codex");
    const p = chairs[0].prompt;
    const pos = ["opening by claude", "opening by codex", "opening by gemini"].map((s) => p.indexOf(s));
    expect(pos.every((i) => i >= 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(p).toContain("No valid peer ballots were available");
    expect(t.findings.items).toHaveLength(1);
    expect(t.outcome).toBe("council_verdict");
    expect(t.rankingFallback).toBe("no_valid_ballots");
    expect(t.chairInputMemberIds).toEqual(["claude", "codex", "gemini"]);
    expect(t.leaderboard).toEqual([]);
    expect(t.errors.filter((e: any) => e.stage === "rank")).toHaveLength(3);
    expect(Object.values(t.states)).toEqual(["failed", "failed", "failed"]);
    expect(UNRANKED_NOTE).toContain("Debate skipped");
  });

  it("one valid ballot after repair stays ranked", async () => {
    const c = newCalls();
    const { events, t } = await run([member(c, "claude", { rank: "repairGood" }), member(c, "codex"), member(c, "gemini")], { rounds: 0 });
    expect((events.find((e) => e.type === "rankings") as any).fallback).toBeUndefined();
    expect(t.leaderboard.length).toBeGreaterThan(0);
    expect(t.rankingFallback).toBeUndefined();
    expect(t.outcome).toBe("council_verdict");
  });

  it("failed post-debate re-rank keeps the initial ranking", async () => {
    const c = newCalls();
    let rankCalls = 0;
    const ms = ["claude", "codex", "gemini"].map((id) => {
      const base = member(c, id, { rank: "good" });
      return { ...base, ask: (p: string, s: AbortSignal, o?: any) => {
        const isRank = p.includes('"ranking"') && !p.includes("council chairman") && !p.includes("You are the chairman");
        if (isRank && ++rankCalls > 3) return member(c, id, { rank: "bad" }).ask(p, s, o);
        return base.ask(p, s, o);
      } } as CouncilMember;
    });
    const { events, t } = await run(ms, { rounds: 1 });
    const first = (events.find((e) => e.type === "rankings") as any).leaderboard;
    expect(first.length).toBe(3);
    expect(t.leaderboard).toEqual(first);
    expect(t.errors.filter((e: any) => e.stage === "rank").length).toBeGreaterThan(0);
    expect(t.rankingFallback).toBeUndefined();
    expect(t.outcome).toBe("council_verdict");
  });

  it("ranking never attempted with two members", async () => {
    const c = newCalls();
    const { t, stages } = await run([member(c, "claude"), member(c, "codex")]);
    expect(stages).not.toContain("rank");
    expect(t.rankingFallback).toBeUndefined();
    expect(t.outcome).toBe("council_verdict");
  });

  it("fewer than two usable openings keeps today's path", async () => {
    const c = newCalls();
    const { events, t } = await run([member(c, "claude"), member(c, "codex", { answer: "think", reasoning: true }), member(c, "gemini", { answer: "think", reasoning: true })]);
    expect(c.all.some((x) => x.prompt.includes("No valid peer ballots"))).toBe(false);
    expect((events.find((e) => e.type === "rankings") as any)?.fallback).toBeUndefined();
    expect(t.rankingFallback).toBeUndefined();
    expect(t.outcome).toBe("single_member_answer");
  });

  it("fewer than two usable openings without singleAnswer: ranking runs, no fallback, no chair", async () => {
    const c = newCalls();
    const { events, t, stages } = await run(
      [member(c, "claude"), member(c, "codex", { answer: "think", reasoning: true }), member(c, "gemini", { answer: "think", reasoning: true })],
      { singleAnswer: undefined },
    );
    expect(stages).toContain("rank");
    expect(c.all.some((x) => x.kind === "rank")).toBe(true);
    expect((events.find((e) => e.type === "rankings") as any)?.fallback).toBeUndefined();
    expect(t.rankingFallback).toBeUndefined();
    expect(chairCalls(c)).toHaveLength(0);
    expect(c.all.some((x) => x.prompt.includes("No valid peer ballots"))).toBe(false);
  });

  it("cancellation right after the fallback event drops the marker", async () => {
    const c = newCalls();
    const ac = new AbortController();
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({
      question: "Q?", members: ["claude", "codex", "gemini"].map((id) => member(c, id)), rounds: 2,
      chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, mode: "review", artifactKind: "git-diff",
      artifact: PATCH, singleAnswer: "return", signal: ac.signal,
    } as any)) {
      events.push(e);
      if (e.type === "rankings" && (e as any).fallback) ac.abort();
    }
    const t = (events.find((e) => e.type === "done") as any).transcript;
    expect(chairCalls(c)).toHaveLength(0);
    expect(t.outcome).toBe("cancelled");
    expect(t.rankingFallback).toBeUndefined();
  });

  it("cancellation during ranking never falls back", async () => {
    const c = newCalls();
    const ac = new AbortController();
    const ms = ["claude", "codex", "gemini"].map((id) => member(c, id, { onRank: () => ac.abort() }));
    const { events, t } = await run(ms, { signal: ac.signal });
    expect(t.outcome).toBe("cancelled");
    expect(chairCalls(c)).toHaveLength(0);
    expect((events.find((e) => e.type === "rankings") as any)?.fallback).toBeUndefined();
    expect(t.rankingFallback).toBeUndefined();
  });

  it("unavailable fixed chair falls to the first usable member in roster order", async () => {
    const c = newCalls();
    const { t } = await run(
      [member(c, "claude"), member(c, "codex"), member(c, "gemini", { answer: "fail" }), member(c, "local-qwen")],
      { chairman: { mode: "fixed", id: "gemini" } },
    );
    const chairs = chairCalls(c);
    expect(chairs).toHaveLength(1);
    expect(chairs[0].id).toBe("claude");
    expect(t.chairInputMemberIds).toEqual(["claude", "codex", "local-qwen"]);
    expect(c.all).toHaveLength(4 + 6 + 1);
  });

  it("voted chair without claude in the roster is the first usable member", async () => {
    const c = newCalls();
    await run([member(c, "codex"), member(c, "gemini"), member(c, "local-qwen")], { chairman: { mode: "voted" } });
    expect(chairCalls(c).map((x) => x.id)).toEqual(["codex"]);
  });

  it("failed fallback chair is not retried", async () => {
    const c = newCalls();
    const { t } = await run([member(c, "claude", { chair: "throw" }), member(c, "codex"), member(c, "gemini")]);
    expect(chairCalls(c)).toHaveLength(1);
    expect(c.all).toHaveLength(10);
    expect(t.outcome).toBe("no_verdict");
    expect(t.rankingFallback).toBe("no_valid_ballots");
    expect(t.chairInputMemberIds).toBeUndefined();
    expect(t.error).toBeTruthy();
  });

  it("findings-only chair reply is no_verdict with one chair call", async () => {
    const c = newCalls();
    const { t } = await run([member(c, "claude", { chair: block({ findings: [good] }) }), member(c, "codex"), member(c, "gemini")]);
    expect(chairCalls(c)).toHaveLength(1);
    expect(t.outcome).toBe("no_verdict");
    expect(t.error).toBeTruthy();
  });

  it("ranked and quick verdicts record chairInputMemberIds in prompt order", async () => {
    const c = newCalls();
    const { t } = await run([member(c, "claude", { rank: "good" }), member(c, "codex", { rank: "good" }), member(c, "gemini", { rank: "good" })], { rounds: 0 });
    expect([...t.chairInputMemberIds].sort()).toEqual(["claude", "codex", "gemini"]);
    expect(t.chairInputMemberIds).toEqual(t.leaderboard.map((e: any) => e.memberId));
    const q = await run([member(newCalls(), "claude"), member(newCalls(), "codex", { answer: "fail" }), member(newCalls(), "gemini")], { quick: true });
    expect(q.t.chairInputMemberIds).toEqual(["claude", "gemini"]);
  });
});
