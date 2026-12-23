import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { failureLine, runOutcome, skippedLine, stageFailures } from "../src/outcome.js";
import { CouncilEvent, CouncilMember, MemberError } from "../src/types.js";

const prompts: string[] = [];
interface Opt { failAnswer?: boolean; failRank?: boolean; badBallot?: boolean; failDebate?: boolean; failChair?: boolean; text?: string; reasoning?: boolean }
let chairCalls = 0;

function member(id: string, o: Opt = {}): CouncilMember {
  const m = mockMember({
    id,
    respond: (prompt) => {
      prompts.push(prompt);
      if (/chairman/i.test(prompt)) {
        chairCalls++;
        if (o.failChair) throw new MemberError(id, "exit", "chair boom");
        return `VERDICT by ${id}`;
      }
      if (prompt.includes('"ranking"')) {
        if (o.badBallot) return "not a ballot";
        if (o.failRank) throw new MemberError(id, "timeout", "rank idle");
        const labels = [...new Set([...prompt.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
        return JSON.stringify({ ranking: labels, critiques: Object.fromEntries(labels.map((l) => [l, "ok"])) });
      }
      if (prompt.includes('"rebuttal"')) {
        if (o.failDebate) throw new MemberError(id, "exit", "debate boom");
        return JSON.stringify({ rebuttal: "r", revised: "rev" });
      }
      if (o.failAnswer) throw new MemberError(id, "exit", "answer boom");
      return o.text ?? `answer of ${id}`;
    },
  });
  return o.reasoning ? { ...m, reasoning: true } : m;
}

async function run(members: CouncilMember[], extra: Record<string, unknown> = {}) {
  prompts.length = 0;
  chairCalls = 0;
  const events: CouncilEvent[] = [];
  for await (const e of runCouncil({
    question: "Q",
    members,
    rounds: 0,
    chairman: { mode: "fixed", id: members[0].id },
    timeoutMs: 1000,
    ...extra,
  } as any)) events.push(e);
  const done = events.find((e) => e.type === "done") as any;
  const stages = events.filter((e) => e.type === "stage_start").map((e: any) => e.stage);
  return { events, t: done.transcript, stages };
}

const single = { singleAnswer: "return" };

describe("runCouncil outcome", () => {
  it("every member failing ranking now gets one unranked chair attempt", async () => {
    const { t } = await run(["claude", "codex", "gemini"].map((id) => member(id, { failRank: true })));
    expect(chairCalls).toBe(1);
    expect(t.verdict).toBe("VERDICT by claude");
    expect(t.rankingFallback).toBe("no_valid_ballots");
    expect(t.outcome).toBe("council_verdict");
  });
  it("says every chairman attempt failed only when one was tried", async () => {
    const { t } = await run(["claude", "codex"].map((id) => member(id, { failChair: true })));
    expect(chairCalls).toBeGreaterThan(0);
    expect(t.error).toBe("every chairman attempt failed");
  });

  it("singleAnswer return: one usable answer skips rank and chairman", async () => {
    const { t, stages } = await run([member("claude"), member("codex", { failAnswer: true })], single);
    expect(t.outcome).toBe("single_member_answer");
    expect(t.singleMemberAnswer).toEqual({ memberId: "claude", text: "answer of claude" });
    expect(t.verdict).toBeNull();
    expect(t.error).toBeUndefined();
    expect(prompts.some((p) => /chairman/i.test(p) || p.includes('"ranking"'))).toBe(false);
    expect(stages).not.toContain("rank");
    expect(stages).not.toContain("chairman");
  });

  it("one member only", async () => {
    const { t } = await run([member("claude")], single);
    expect(t.outcome).toBe("single_member_answer");
    expect(t.singleMemberAnswer.memberId).toBe("claude");
  });

  it("a think-only reasoning answer is not usable", async () => {
    const { t } = await run([member("claude"), member("deep", { reasoning: true, text: "<think>x</think>" })], single);
    expect(t.outcome).toBe("single_member_answer");
    expect(t.singleMemberAnswer.memberId).toBe("claude");
  });

  it("quick with one usable answer makes no chair call", async () => {
    const { t } = await run([member("claude"), member("codex", { failAnswer: true })], { ...single, quick: true });
    expect(t.outcome).toBe("single_member_answer");
    expect(chairCalls).toBe(0);
  });

  it("singleAnswer return: a reply that cleans to blank is an answer-stage empty failure", async () => {
    const { t, events } = await run([member("claude"), member("local-deepseek", { reasoning: true, text: "<think>only thinking</think>" })], single);
    const ev = events.filter((e: any) => e.memberId === "local-deepseek" && e.stage === "answer");
    expect(ev.some((e) => e.type === "member_answer")).toBe(false);
    expect(ev.find((e) => e.type === "member_error")).toMatchObject({ kind: "empty" });
    expect(t.answers["local-deepseek"]).toBeUndefined();
    expect(t.states["local-deepseek"]).toBe("failed");
    expect(t.errors).toContainEqual(expect.objectContaining({ stage: "answer", memberId: "local-deepseek", kind: "empty" }));
    expect(t.usage.filter((u: any) => u.memberId === "local-deepseek" && u.stage === "answer")).toHaveLength(1);
    expect(t.outcome).toBe("single_member_answer");
  });

  it("without singleAnswer a blank cleaned reply is still recorded as an answer", async () => {
    const { events, t } = await run([member("claude"), member("local-deepseek", { reasoning: true, text: "<think>only thinking</think>" })]);
    expect(events.some((e: any) => e.type === "member_answer" && e.memberId === "local-deepseek")).toBe(true);
    expect(t.states["local-deepseek"]).toBe("ok");
  });

  it("without singleAnswer the chair still synthesizes a lone answer", async () => {
    const { t } = await run([member("claude"), member("codex", { failAnswer: true })]);
    expect(t.outcome).toBe("council_verdict");
    expect(chairCalls).toBe(1);
  });

  it("singleAnswer return with zero usable answers ends failed", async () => {
    const { t } = await run([member("a", { failAnswer: true }), member("b", { failAnswer: true })], single);
    expect(t.outcome).toBe("failed");
    expect(t.verdict).toBeNull();
    expect(t.error).toBe("no usable answers from any member");
    expect(chairCalls).toBe(0);
  });

  it("every member failing is failed", async () => {
    const { t } = await run([member("a", { failAnswer: true }), member("b", { failAnswer: true })]);
    expect(t.outcome).toBe("failed");
    expect(t.verdict).toBeNull();
  });

  it("the fixed chair keeps its seat after an unreadable ballot, but not after a timeout", async () => {
    const chairman = { mode: "fixed", id: "claude" };
    const bad = await run([member("claude", { badBallot: true }), member("codex"), member("gemini")], { chairman });
    expect(bad.t.states.claude).toBe("failed");
    expect(bad.t.chairmanId).toBe("claude");
    const slow = await run([member("claude", { failRank: true }), member("codex"), member("gemini")], { chairman });
    expect(slow.t.chairmanId).not.toBe("claude");
  });

  it("an unreadable ballot does not seat a chair whose answer was blank", async () => {
    const blank = member("claude", { badBallot: true, reasoning: true, text: "<think>only thinking</think>" });
    const { t } = await run([blank, member("codex"), member("gemini")], { chairman: { mode: "fixed", id: "claude" } });
    expect(t.chairmanId).not.toBe("claude");
    expect(t.outcome).toBe("council_verdict");
  });

  it("a rank failure followed by a verdict is council_verdict", async () => {
    const { t } = await run([member("a"), member("b"), member("c", { failRank: true })], single);
    expect(t.outcome).toBe("council_verdict");
    expect(stageFailures(t)).toContainEqual(expect.objectContaining({ memberId: "c", stage: "rank" }));
  });

  it("a debate failure followed by a verdict is council_verdict", async () => {
    const { t } = await run([member("a"), member("b", { failDebate: true }), member("c")], { ...single, rounds: 1 });
    expect(t.outcome).toBe("council_verdict");
    expect(stageFailures(t)).toContainEqual(expect.objectContaining({ memberId: "b", stage: "debate" }));
  });

  it("a fallback chair succeeding is council_verdict with the chairman failure listed", async () => {
    const { t } = await run([member("a", { failChair: true }), member("b")], single);
    expect(t.outcome).toBe("council_verdict");
    expect(stageFailures(t)).toContainEqual(expect.objectContaining({ memberId: "a", stage: "chairman" }));
  });

  it("two usable answers and every chair failing is no_verdict", async () => {
    const { t } = await run([member("a", { failChair: true }), member("b", { failChair: true })], single);
    expect(t.outcome).toBe("no_verdict");
  });

  it("an aborted run is cancelled and stageFailures drops cancelled errors", async () => {
    const ac = new AbortController();
    ac.abort();
    const { t } = await run([member("a"), member("b")], { signal: ac.signal });
    expect(t.outcome).toBe("cancelled");
    expect(t.errors.some((e: any) => e.kind === "cancelled")).toBe(true);
    expect(stageFailures(t)).toEqual([]);
  });
});

describe("outcome helpers", () => {
  it("runOutcome reads legacy records", () => {
    expect(runOutcome({ verdict: "v" })).toBe("council_verdict");
    expect(runOutcome({ verdict: null })).toBe("failed");
  });
  it("skippedLine hints only for a missing CLI", () => {
    expect(skippedLine({ memberId: "gemini", reason: "not found" })).toBe(
      "Skipped gemini: not found (install it, or leave it out of --members; see council doctor)",
    );
    expect(skippedLine({ memberId: "codex", reason: "exit 1" })).toBe("Skipped codex: exit 1");
  });
  it("failureLine", () => {
    expect(failureLine({ memberId: "codex", stage: "rank", kind: "timeout", message: "idle" })).toBe("codex failed in rank (timeout): idle");
  });
});
