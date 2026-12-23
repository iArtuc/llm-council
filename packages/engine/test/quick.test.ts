import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { CouncilEvent, CouncilMember, MemberError } from "../src/types.js";

const calls: Array<{ id: string; prompt: string }> = [];

function member(id: string, opts: { failAnswer?: boolean; failChair?: boolean } = {}): CouncilMember {
  const m = mockMember({
    id,
    respond: (prompt) => {
      calls.push({ id, prompt });
      if (prompt.includes("council chairman") || prompt.includes("You are the chairman")) {
        if (opts.failChair) throw new MemberError(id, "exit", "chair boom");
        return `VERDICT by ${id}`;
      }
      if (prompt.includes('"ranking"')) {
        const labels = [...new Set([...prompt.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
        return JSON.stringify({ ranking: labels, critiques: Object.fromEntries(labels.map((l) => [l, "ok"])) });
      }
      if (prompt.includes('"rebuttal"')) return JSON.stringify({ rebuttal: "r", revised: "rev" });
      if (opts.failAnswer) throw new MemberError(id, "exit", "answer boom");
      return "an answer";
    },
  });
  return m;
}

async function run(members: CouncilMember[], extra: Record<string, unknown> = {}) {
  const events: CouncilEvent[] = [];
  for await (const e of runCouncil({
    question: "Q",
    members,
    rounds: 2,
    chairman: { mode: "fixed", id: members[0].id },
    timeoutMs: 1000,
    quick: true,
    ...extra,
  } as any)) events.push(e);
  const done = events.find((e) => e.type === "done") as any;
  return { events, t: done.transcript };
}

describe("quick pass", () => {
  it("skips rank and debate, one chairman call", async () => {
    calls.length = 0;
    const { events, t } = await run([member("m1"), member("m2"), member("m3"), member("m4")]);
    const stages = events.filter((e) => e.type === "stage_start").map((e: any) => e.stage);
    expect(stages).not.toContain("rank");
    expect(stages).not.toContain("debate");
    expect(events.filter((e: any) => e.type === "member_start" && e.stage === "chairman")).toHaveLength(1);
    expect(calls).toHaveLength(5);
    expect(t.verdict).toBeTruthy();
    expect(t.quick).toBe(true);
    expect(t.usage.some((u: any) => u.stage === "rank")).toBe(false);
  });

  it("falls to the first ok member when the fixed chair failed answering", async () => {
    const { t } = await run([member("m1", { failAnswer: true }), member("m2"), member("m3")]);
    expect(t.chairmanId).toBe("m2");
  });

  it("voted uses the default chairman (claude) when it answered, else first ok", async () => {
    let r = await run([member("codex"), member("claude")], { chairman: { mode: "voted" } });
    expect(r.t.chairmanId).toBe("claude");
    r = await run([member("codex"), member("gemini")], { chairman: { mode: "voted" } });
    expect(r.t.chairmanId).toBe("codex");
  });

  it("a failed chair gets no fallback and keeps the answers", async () => {
    const { events, t } = await run([member("m1", { failChair: true }), member("m2"), member("m3")]);
    expect(events.filter((e: any) => e.type === "member_start" && e.stage === "chairman")).toHaveLength(1);
    expect(t.verdict).toBeNull();
    expect(Object.keys(t.answers).sort()).toEqual(["m1", "m2", "m3"]);
    expect(t.error).toMatch(/^quick chairman failed:/);
  });

  it("chairman prompt carries the quick note and no member id", async () => {
    calls.length = 0;
    await run([member("m1"), member("m2"), member("m3")]);
    const chair = calls.find((c) => c.prompt.includes("chairman"))!;
    expect(chair.prompt).toContain("no peer ranking (quick pass)");
    expect(chair.prompt).not.toMatch(/\bm[123]\b/);
  });

  it("a non-quick run still ranks and has no quick key", async () => {
    const { events, t } = await run([member("m1"), member("m2"), member("m3")], { quick: false, rounds: 0 });
    expect(events.some((e: any) => e.type === "stage_start" && e.stage === "rank")).toBe(true);
    expect("quick" in t).toBe(false);
  });
});

describe("quick chairman framing", () => {
  it("says roster order, not best-first, only when quick", async () => {
    const { MODES } = await import("../src/modes.js");
    const view = { answers: [{ label: "A", text: "a" }, { label: "B", text: "b" }], critiquesByLabel: {}, disagreement: "low" } as any;
    for (const mode of ["critique", "review", "decide"] as const) {
      expect(MODES[mode].chairman("q", view, "art", undefined, true)).toContain("COUNCIL RESPONSES (roster order, unranked)");
      expect(MODES[mode].chairman("q", view, "art", undefined, false)).toContain("COUNCIL RESPONSES (best-first)");
    }
    expect(MODES.ask.chairman("q", view, undefined, undefined, true)).not.toContain("best-first by peer ranking");
  });
});
