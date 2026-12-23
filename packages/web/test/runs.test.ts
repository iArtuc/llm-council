import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MAX_ACTIVE_RUNS } from "@council/engine";
import { createRunRegistry } from "../src/runs.js";

const ORPHAN = 1000;
const RETAIN = 5000;
const make = () => {
  const reg = createRunRegistry({ orphanMs: ORPHAN, retentionMs: RETAIN });
  const run = reg.create(reg.reserve()!);
  const aborts = vi.fn();
  run.abort.signal.addEventListener("abort", aborts);
  return { reg, run, aborts };
};
const done = { type: "done", status: "completed" };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("run registry orphan timer", () => {
  it("aborts a never-subscribed run after orphanMs with reason orphan", () => {
    const { run } = make();
    vi.advanceTimersByTime(ORPHAN);
    expect(run.abort.signal.aborted).toBe(true);
    expect(run.reason).toBe("orphan");
    expect(run.state).toBe("cancelling");
  });

  it("arms only when the last of two subscribers leaves", () => {
    const { reg, run } = make();
    const a = reg.subscribe(run, 0, () => true);
    const b = reg.subscribe(run, 0, () => true);
    a();
    vi.advanceTimersByTime(ORPHAN * 2);
    expect(run.abort.signal.aborted).toBe(false);
    b();
    vi.advanceTimersByTime(ORPHAN);
    expect(run.abort.signal.aborted).toBe(true);
  });

  it("a reconnect before orphanMs keeps the run alive", () => {
    const { reg, run } = make();
    const a = reg.subscribe(run, 0, () => true);
    a();
    vi.advanceTimersByTime(ORPHAN - 1);
    reg.subscribe(run, 0, () => true);
    vi.advanceTimersByTime(ORPHAN * 3);
    expect(run.abort.signal.aborted).toBe(false);
  });

  it("a reconnect after the orphan abort leaves it cancelling with reason orphan and one abort", () => {
    const { reg, run, aborts } = make();
    vi.advanceTimersByTime(ORPHAN);
    const unsub = reg.subscribe(run, 0, () => true);
    unsub();
    vi.advanceTimersByTime(ORPHAN * 3);
    expect(run.state).toBe("cancelling");
    expect(run.reason).toBe("orphan");
    expect(aborts).toHaveBeenCalledTimes(1);
  });
});

describe("run registry abort races", () => {
  it("cancel then completion: one abort, one done", () => {
    const { reg, run, aborts } = make();
    expect(reg.cancel(run.id, "user")).toEqual({ status: "cancelling", reason: "user" });
    expect(reg.cancel(run.id, "user")).toEqual({ status: "cancelling", reason: "user" });
    reg.commit(run, done);
    expect(aborts).toHaveBeenCalledTimes(1);
    expect(run.buffer.filter((b) => (b.event as any).type === "done")).toHaveLength(1);
  });

  it("completion then cancel reports done and aborts nothing", () => {
    const { reg, run, aborts } = make();
    reg.commit(run, done);
    expect(reg.cancel(run.id, "user")).toEqual({ status: "done" });
    expect(aborts).not.toHaveBeenCalled();
  });

  it("orphan then completion, and completion then orphan: at most one abort, one done", () => {
    const first = make();
    vi.advanceTimersByTime(ORPHAN);
    first.reg.commit(first.run, done);
    vi.advanceTimersByTime(ORPHAN * 2);
    expect(first.aborts).toHaveBeenCalledTimes(1);
    expect(first.run.buffer).toHaveLength(1);

    const second = make();
    second.reg.commit(second.run, done);
    vi.advanceTimersByTime(ORPHAN * 2);
    expect(second.aborts).not.toHaveBeenCalled();
    expect(second.run.buffer).toHaveLength(1);
    expect(second.run.reason).toBeUndefined();
  });

  it("a user cancel wins over a later orphan timer", () => {
    const { reg, run } = make();
    reg.cancel(run.id, "user");
    vi.advanceTimersByTime(ORPHAN * 2);
    expect(run.reason).toBe("user");
  });
});

describe("run registry capacity and retention", () => {
  it("a cancelling run still counts; commit frees it", () => {
    const reg = createRunRegistry({ orphanMs: ORPHAN, retentionMs: RETAIN });
    const runs = Array.from({ length: MAX_ACTIVE_RUNS }, () => reg.create(reg.reserve()!));
    expect(reg.reserve()).toBeNull();
    reg.cancel(runs[0].id, "user");
    expect(reg.reserve()).toBeNull();
    reg.commit(runs[0], done);
    const token = reg.reserve();
    expect(token).not.toBeNull();
    expect(reg.reserve()).toBeNull(); // the reservation holds the slot
    reg.release(token!);
    expect(reg.reserve()).not.toBeNull();
  });

  it("is retained until retentionMs after commit, whatever reads happen", () => {
    const { reg, run } = make();
    reg.commit(run, done);
    vi.advanceTimersByTime(RETAIN - 1);
    reg.subscribe(run, 0, () => true);
    expect(reg.get(run.id)).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(reg.get(run.id)).toBeUndefined();
  });
});

describe("run registry subscribe", () => {
  it("runs cleanup once however often unsubscribe is called", () => {
    const { reg, run } = make();
    const a = reg.subscribe(run, 0, () => true);
    const b = reg.subscribe(run, 0, () => true);
    a(); a(); a();
    vi.advanceTimersByTime(ORPHAN * 2);
    expect(run.abort.signal.aborted).toBe(false); // b is still there
    b();
  });

  it("replays ids above the cursor, then follows appends in order", () => {
    const { reg, run } = make();
    for (const n of [1, 2, 3, 4]) reg.append(run, { n });
    const seen: number[] = [];
    reg.subscribe(run, 2, (id) => { seen.push(id); return true; });
    expect(seen).toEqual([3, 4]);
    reg.append(run, { n: 5 });
    reg.commit(run, done);
    expect(seen).toEqual([3, 4, 5, 6]);
  });

  it("pauses under backpressure and resumes from the buffer", () => {
    const { reg, run } = make();
    const seen: number[] = [];
    const sub = reg.subscribe(run, 0, (id) => { seen.push(id); return false; });
    reg.append(run, { n: 1 });
    reg.append(run, { n: 2 });
    expect(seen).toEqual([1]);
    sub.resume();
    expect(seen).toEqual([1, 2]);
  });
});
