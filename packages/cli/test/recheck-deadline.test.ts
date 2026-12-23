import { describe, it, expect } from "vitest";
import { MemberError, type CouncilMember } from "@council/engine";
import { executeRecheck, type Prepared } from "../src/recheck-op.js";

describe("executeRecheck deadline", () => {
  it("the caller's timer decides, even when it fires a moment after the deadline", async () => {
    const hang: CouncilMember = {
      id: "claude", name: "claude",
      async *ask(_p, signal) { await new Promise((_, rej) => signal.addEventListener("abort", () => rej(new MemberError("claude", "cancelled", "aborted")))); yield ""; },
    };
    const prep = { member: "claude", evidence: { text: "", chars: 0, overCap: false, settled: [], pending: [{ id: 1, path: "a.ts", title: "t", region: {}, slice: [] }] } } as unknown as Prepared;
    const c = new AbortController();
    setTimeout(() => c.abort(), 150);
    const r = await executeRecheck(prep, { signal: c.signal, deadlineAt: Date.now() + 50, deps: { doctor: async (ids: string[]) => ids.map((id) => ({ memberId: id, ok: true })), roster: () => [hang] } as any });
    expect(r).toEqual({ aborted: true });
  });
});
