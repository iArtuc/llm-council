import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { CouncilMember, MemberError, Transcript } from "../src/types.js";

const isRank = (p: string) => p.includes("### Response");
const ballot = (p: string) => {
  const labels = [...p.matchAll(/### Response ([A-Z])/g)].map((m) => m[1]);
  return JSON.stringify({ ranking: labels, critiques: {} });
};

function member(id: string, opts: { tokens?: boolean; failRank?: boolean } = {}): CouncilMember {
  return {
    id, name: id,
    async *ask(prompt, _signal, ask) {
      if (opts.tokens) ask?.onUsage?.({ inputTokens: 100, outputTokens: 10, costUsd: 0.01 });
      if (isRank(prompt)) {
        if (opts.failRank) throw new MemberError(id, "exit", "boom");
        yield ballot(prompt);
      } else yield `answer ${id}`;
    },
  };
}

async function run(members: CouncilMember[], rounds = 0): Promise<Transcript> {
  let t: Transcript | undefined;
  for await (const e of runCouncil({ question: "q", members, rounds, chairman: { mode: "fixed", id: "a" }, timeoutMs: 1000 })) {
    if (e.type === "done") t = e.transcript;
  }
  return t!;
}

describe("usage reporting", () => {
  it("records one entry per member per stage with the tokens its CLI reported", async () => {
    const t = await run([member("a", { tokens: true }), member("b"), member("c", { tokens: true })]);
    const byKey = Object.fromEntries(t.usage!.map((u) => [`${u.stage}:${u.memberId}`, u]));
    expect(Object.keys(byKey).sort()).toEqual([
      "answer:a", "answer:b", "answer:c", "chairman:a", "rank:a", "rank:b", "rank:c",
    ]);
    expect(byKey["answer:a"]).toMatchObject({ ok: true, inputTokens: 100, outputTokens: 10, costUsd: 0.01 });
    expect(byKey["answer:b"].inputTokens).toBeUndefined(); // CLI reported nothing
    for (const u of t.usage!) expect(u.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("folds rank retries into one entry and marks failures", async () => {
    const t = await run([member("a"), member("b"), member("c", { tokens: true, failRank: true })]);
    const rankC = t.usage!.filter((u) => u.stage === "rank" && u.memberId === "c");
    expect(rankC).toHaveLength(1);
    expect(rankC[0]).toMatchObject({ ok: false, calls: 2, inputTokens: 200, outputTokens: 20 }); // structured try + plain retry
    expect(rankC[0].retryReason).toBe("exit: boom"); // why the first (schema) attempt failed
    expect(t.usage!.find((u) => u.stage === "rank" && u.memberId === "a")!.calls).toBeUndefined(); // one call: field omitted
    expect(t.usage!.find((u) => u.stage === "rank" && u.memberId === "a")!.retryReason).toBeUndefined();
  });

  it("times each stage in run order, debate rounds included", async () => {
    const t = await run([member("a"), member("b"), member("c")], 1);
    expect(t.stageTimings!.map((s) => s.round ? `${s.stage}${s.round}` : s.stage)).toEqual(["answer", "rank", "debate1", "rank", "chairman"]);
    const debate = t.usage!.filter((u) => u.stage === "debate");
    expect(debate.every((u) => u.round === 1)).toBe(true);
  });
});
