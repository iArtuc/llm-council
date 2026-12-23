import { describe, it, expect } from "vitest";
import { reducePanels, type Panels } from "../src/interactive/panel-state.js";
import type { CouncilEvent } from "@council/engine";

const W = { firstOutputGraceMs: 300_000, idleMs: 90_000, hardCeilingMs: 99 };
const start = (memberId: string, stage: any = "answer"): CouncilEvent =>
  ({ type: "member_start", stage, memberId, ...W });

describe("reducePanels", () => {
  it("pre-creates queued rows from stage_start.members with queuedAtMs", () => {
    const p = reducePanels({}, { type: "stage_start", stage: "answer", members: ["a", "b"] }, 1000);
    expect(p.a.state).toBe("queued");
    expect(p.a.queuedAtMs).toBe(1000);
    expect(p.b.state).toBe("queued");
  });

  it("member_start flips to running with startMs and the windows", () => {
    let p: Panels = reducePanels({}, { type: "stage_start", stage: "answer", members: ["a"] }, 1000);
    p = reducePanels(p, start("a"), 1500);
    expect(p.a.state).toBe("running");
    expect(p.a.startMs).toBe(1500);
    expect(p.a.idleMs).toBe(90_000);
    expect(p.a.hardCeilingMs).toBe(99);
  });

  it("member_chunk accumulates chars and stamps lastChunkMs", () => {
    let p: Panels = reducePanels({}, start("a"), 1000);
    p = reducePanels(p, { type: "member_chunk", stage: "answer", memberId: "a", text: "hello" }, 1200);
    expect(p.a.chars).toBe(5);
    expect(p.a.lastChunkMs).toBe(1200);
  });

  it("member_answer marks done; member_error marks failed with kind + timeoutReason", () => {
    let p: Panels = reducePanels({}, start("a"), 1000);
    p = reducePanels(p, { type: "member_answer", stage: "answer", memberId: "a", text: "x" }, 2000);
    expect(p.a.state).toBe("done");
    let q: Panels = reducePanels({}, start("b"), 1000);
    q = reducePanels(q, { type: "member_error", stage: "answer", memberId: "b", kind: "timeout", message: "t", timeoutReason: "idle" }, 2000);
    expect(q.b.state).toBe("failed");
    expect(q.b.errorKind).toBe("timeout");
    expect(q.b.timeoutReason).toBe("idle");
  });

  it("ignores chairman-stage events (verdict is rendered separately)", () => {
    const p = reducePanels({}, start("a", "chairman"), 1000);
    expect(p.a).toBeUndefined();
  });

  it("re-pre-creates queued on a second stage_start (post-debate re-rank reset)", () => {
    let p: Panels = reducePanels({}, start("a"), 1000);
    p = reducePanels(p, { type: "member_answer", stage: "answer", memberId: "a", text: "x" }, 1100);
    p = reducePanels(p, { type: "stage_start", stage: "rank", members: ["a"] }, 2000);
    expect(p.a.state).toBe("queued");
    expect(p.a.queuedAtMs).toBe(2000);
  });
});
