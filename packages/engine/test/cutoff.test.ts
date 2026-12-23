import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { CouncilEvent, CouncilMember, MemberError } from "../src/types.js";

const answerOf = (id: string) => mockMember({
  id,
  respond: (p) => (p.includes("chairman") ? `VERDICT by ${id}` : `answer ${id}`),
});

/** Hangs until its signal aborts, then throws; optionally streams a partial chunk first. */
function hanging(id: string, state: { fired: boolean }, opts: { partial?: boolean; group?: string } = {}): CouncilMember {
  return {
    id, name: id, concurrencyGroup: opts.group,
    async *ask(_p, signal) {
      if (opts.partial) yield "partial";
      await new Promise<void>((_r, rej) => signal.addEventListener("abort", () => { state.fired = true; rej(new MemberError(id, "cancelled", "aborted")); }, { once: true }));
    },
  };
}

async function run(members: CouncilMember[], extra: Record<string, unknown> = {}) {
  const events: CouncilEvent[] = [];
  for await (const e of runCouncil({
    question: "Q", members, rounds: 0, chairman: { mode: "fixed", id: members[0].id },
    timeoutMs: 5000, quick: true, answerCutoffMs: 50, ...extra,
  } as any)) events.push(e);
  return { events, t: (events.find((e) => e.type === "done") as any).transcript };
}

describe("answer cutoff", () => {
  it("cuts off a hanging member and runs the chair on the rest", async () => {
    const st = { fired: false };
    const prompts: string[] = [];
    const a = mockMember({ id: "a", respond: (p) => { prompts.push(p); return p.includes("chairman") ? "VERDICT" : "answer a"; } });
    const { events, t } = await run([a, answerOf("b"), hanging("c", st)]);
    const err = events.find((e: any) => e.type === "member_error" && e.memberId === "c") as any;
    expect(err.kind).toBe("timeout");
    expect(err.timeoutReason).toBe("cutoff");
    expect(st.fired).toBe(true);
    const chair = prompts.find((p) => p.includes("chairman"))!;
    expect(chair).toContain("answer a");
    expect(chair).toContain("answer b");
    expect(t.outcome).toBe("council_verdict");
    expect(t.cutoffMembers).toEqual(["c"]);
    expect(t.answers.c).toBeUndefined();
  });

  it("never keeps partial output of a cut-off member", async () => {
    const { t } = await run([answerOf("a"), answerOf("b"), hanging("c", { fired: false }, { partial: true })]);
    expect(t.answers.c).toBeUndefined();
  });

  it("cancels a member queued behind the hanging one in its group", async () => {
    const asked: string[] = [];
    const queued: CouncilMember = { ...answerOf("d"), concurrencyGroup: "g", async *ask() { asked.push("d"); yield "x"; } };
    const { events, t } = await run([answerOf("a"), hanging("c", { fired: false }, { group: "g" }), queued]);
    const err = events.find((e: any) => e.type === "member_error" && e.memberId === "d") as any;
    expect(err.kind).toBe("cancelled");
    expect(events.some((e: any) => e.type === "member_start" && e.memberId === "d")).toBe(false);
    expect(asked).toEqual([]);
    expect(t.cutoffMembers).toEqual(expect.arrayContaining(["c", "d"]));
  });

  it("returns the lone answer with singleAnswer return", async () => {
    const { t } = await run([answerOf("a"), hanging("c", { fired: false })], { singleAnswer: "return" });
    expect(t.outcome).toBe("single_member_answer");
  });

  it("fails when every member hangs", async () => {
    const { t } = await run([hanging("a", { fired: false }), hanging("c", { fired: false })]);
    expect(t.outcome).toBe("failed");
  });

  it("starts no member when the cutoff is already spent", async () => {
    const asked: string[] = [];
    const m = (id: string): CouncilMember => ({ ...answerOf(id), async *ask() { asked.push(id); yield `answer ${id}`; } });
    const { events, t } = await run([m("a"), m("b")], { answerCutoffMs: 0 });
    expect(asked).toEqual([]);
    expect(events.some((e: any) => e.type === "member_start" && e.stage === "answer")).toBe(false);
    expect(events.filter((e: any) => e.type === "member_error" && e.kind === "cancelled").map((e: any) => e.memberId)).toEqual(["a", "b"]);
    expect(t.cutoffMembers).toEqual(["a", "b"]);
  });

  it("changes nothing without a cutoff or when all finish in time", async () => {
    const base = mockMember({ id: "s", respond: (p) => (p.includes("chairman") ? "V" : "slow answer") });
    const slow: CouncilMember = { ...base, async *ask(p, sig, o) { await new Promise((r) => setTimeout(r, 100)); yield* base.ask(p, sig, o); } };
    const r1 = await run([slow, answerOf("b")], { answerCutoffMs: undefined });
    expect(r1.t.answers.s).toBe("slow answer");
    expect(r1.t.cutoffMembers).toBeUndefined();
    const r2 = await run([answerOf("a"), answerOf("b")], { answerCutoffMs: 1000 });
    expect(r2.t.cutoffMembers).toBeUndefined();
  });
});
