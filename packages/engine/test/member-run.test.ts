import { describe, it, expect } from "vitest";
import { runMember } from "../src/member-run.js";
import { mockMember } from "../src/adapters/mock.js";
import { CouncilMember, MemberError } from "../src/types.js";

// An adapter that yields `chunks` spaced `gapMs` apart, honoring abort between yields.
function pacedMember(id: string, chunks: string[], gapMs: number): CouncilMember {
  return {
    id,
    name: id,
    async *ask(_p: string, signal: AbortSignal) {
      for (const c of chunks) {
        await new Promise<void>((res, rej) => {
          const t = setTimeout(res, gapMs);
          if (signal.aborted) { clearTimeout(t); rej(new MemberError(id, "cancelled", "aborted")); return; }
          signal.addEventListener("abort", () => { clearTimeout(t); rej(new MemberError(id, "cancelled", "aborted")); }, { once: true });
        });
        yield c;
      }
    },
  };
}

// Waits `queueMs` (a spawn-slot wait), calls onSpawn, then answers after `workMs`.
function queuedMember(queueMs: number, workMs: number): CouncilMember {
  const wait = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); rej(new MemberError("q", "cancelled", "aborted")); }, { once: true });
  });
  return {
    id: "q", name: "q", reportsSpawn: true,
    async *ask(_p, signal, opts) {
      await wait(queueMs, signal);
      opts?.onSpawn?.();
      await wait(workMs, signal);
      yield "done";
    },
  };
}

describe("runMember timers start at spawn", () => {
  it("time queued for a spawn slot counts against neither grace nor ceiling", async () => {
    const text = await runMember(queuedMember(150, 30), "q", { firstOutputGraceMs: 60, idleMs: 60, hardCeilingMs: 100 });
    expect(text).toBe("done");
  });

  it("windows still apply once spawned", async () => {
    await expect(runMember(queuedMember(10, 200), "q", { firstOutputGraceMs: 50, idleMs: 50, hardCeilingMs: 1000 }))
      .rejects.toMatchObject({ kind: "timeout", timeoutReason: "no-output" });
  });

  it("an external cancel still stops a member waiting for a slot", async () => {
    const ctrl = new AbortController();
    const p = runMember(queuedMember(10_000, 10), "q", { hardCeilingMs: 50 }, undefined, ctrl.signal);
    setTimeout(() => ctrl.abort(), 20);
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
  });
});

describe("runMember", () => {
  it("accumulates chunks and reports them via onChunk", async () => {
    const m = mockMember({ id: "x", respond: () => "hello world", chunkSize: 3 });
    const chunks: string[] = [];
    const text = await runMember(m, "q", { hardCeilingMs: 1000 }, (c) => chunks.push(c));
    expect(text).toBe("hello world");
    expect(chunks.join("")).toBe("hello world");
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("throws MemberError(empty) on whitespace-only output", async () => {
    const m = mockMember({ id: "x", respond: () => "   " });
    await expect(runMember(m, "q", { hardCeilingMs: 1000 })).rejects.toMatchObject({ kind: "empty" });
  });

  it("propagates a thrown MemberError", async () => {
    const m = mockMember({ id: "x", respond: () => { throw new MemberError("x", "exit", "boom"); } });
    await expect(runMember(m, "q", { hardCeilingMs: 1000 })).rejects.toMatchObject({ kind: "exit" });
  });

  it("times out into MemberError(timeout) when nothing is produced before grace", async () => {
    const slow = pacedMember("s", ["late"], 5000);
    await expect(
      runMember(slow, "q", { hardCeilingMs: 5000, firstOutputGraceMs: 20 }),
    ).rejects.toMatchObject({ kind: "timeout", timeoutReason: "no-output" });
  });

  it("reports 'timeout' even when the adapter throws 'cancelled' on abort (spawn-faithful)", async () => {
    const spawnLike = pacedMember("s", ["late"], 5000);
    await expect(
      runMember(spawnLike, "q", { hardCeilingMs: 5000, firstOutputGraceMs: 20 }),
    ).rejects.toMatchObject({ kind: "timeout" });
  });

  it("external cancel still reports 'cancelled' even though the adapter aborts the same way", async () => {
    const ac = new AbortController();
    const spawnLike = pacedMember("s", ["late"], 5000);
    const p = runMember(spawnLike, "q", { hardCeilingMs: 5000 }, undefined, ac.signal);
    ac.abort();
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
  });

  it("pre-aborted external signal yields kind 'cancelled'", async () => {
    const ac = new AbortController();
    ac.abort();
    const m = mockMember({ id: "x", respond: () => "answer" });
    await expect(runMember(m, "q", { hardCeilingMs: 5000 }, undefined, ac.signal)).rejects.toMatchObject({ kind: "cancelled" });
  });

  // --- new tiered-timeout tests ---

  it("completes when a member streams steadily within the idle window", async () => {
    const m = pacedMember("ok", ["a", "b", "c", "d"], 20); // 20ms gaps
    const text = await runMember(m, "q", { hardCeilingMs: 5000, firstOutputGraceMs: 200, idleMs: 100 });
    expect(text).toBe("abcd");
  });

  it("aborts with reason 'idle' when output stalls after the first chunk", async () => {
    // first chunk quick, second chunk never within idle window
    const stalling: CouncilMember = {
      id: "stall", name: "stall",
      async *ask(_p, signal) {
        yield "first";
        await new Promise<void>((res, rej) => {
          const t = setTimeout(res, 5000);
          signal.addEventListener("abort", () => { clearTimeout(t); rej(new MemberError("stall", "cancelled", "aborted")); }, { once: true });
        });
        yield "second";
      },
    };
    await expect(
      runMember(stalling, "q", { hardCeilingMs: 5000, firstOutputGraceMs: 1000, idleMs: 30 }),
    ).rejects.toMatchObject({ kind: "timeout", timeoutReason: "idle" });
  });

  it("aborts with reason 'ceiling' when a member streams past the hard ceiling", async () => {
    const forever = pacedMember("inf", Array(1000).fill("x"), 10); // 10ms chunks, ~10s of work
    await expect(
      runMember(forever, "q", { hardCeilingMs: 40, firstOutputGraceMs: 1000, idleMs: 1000 }),
    ).rejects.toMatchObject({ kind: "timeout", timeoutReason: "ceiling" });
  });

  it("ceiling guarantee: a member that ignores abort and returns normally still times out", async () => {
    // Adapter never reads the signal and resolves after the ceiling already fired.
    const ignoresAbort: CouncilMember = {
      id: "rude", name: "rude",
      async *ask(_p, _signal) {
        await new Promise((res) => setTimeout(res, 60));
        yield "done";
      },
    };
    await expect(
      runMember(ignoresAbort, "q", { hardCeilingMs: 20, firstOutputGraceMs: 1000, idleMs: 1000 }),
    ).rejects.toMatchObject({ kind: "timeout", timeoutReason: "ceiling" });
  });
});

describe("runMember heartbeats", () => {
  it("empty-string chunks keep a member alive past the grace window without counting as output", async () => {
    // gap (30ms) > idle (20ms) and total (120ms) > grace (50ms): only heartbeat-aware timers survive.
    const m = pacedMember("x", ["", "", "", "answer"], 30);
    const chunks: string[] = [];
    const text = await runMember(m, "q", { firstOutputGraceMs: 50, idleMs: 20, hardCeilingMs: 1000 }, (c) => chunks.push(c));
    expect(text).toBe("answer");
    expect(chunks).toEqual(["answer"]);
  });

  it("heartbeats alone are still an empty answer", async () => {
    const m = pacedMember("x", ["", ""], 1);
    await expect(runMember(m, "q", { hardCeilingMs: 1000 })).rejects.toMatchObject({ kind: "empty" });
  });
});

describe("runMember stage cutoff", () => {
  const hang = (seen: { aborted: boolean }): CouncilMember => ({
    id: "h", name: "h",
    async *ask(_p, signal) {
      await new Promise<void>((_r, rej) => signal.addEventListener("abort", () => { seen.aborted = true; rej(new MemberError("h", "cancelled", "aborted")); }, { once: true }));
      yield "never";
    },
  });

  it("classifies a cutoff abort as timeout/cutoff and aborts the member", async () => {
    const seen = { aborted: false };
    const cutoff = new AbortController();
    setTimeout(() => cutoff.abort(), 20);
    const err = await runMember(hang(seen), "p", { hardCeilingMs: 5000 }, undefined, undefined, undefined, cutoff.signal).catch((e) => e);
    expect(err).toBeInstanceOf(MemberError);
    expect(err.kind).toBe("timeout");
    expect(err.timeoutReason).toBe("cutoff");
    expect(seen.aborted).toBe(true);
  });

  it("external cancel wins over the cutoff", async () => {
    const ext = new AbortController();
    const cutoff = new AbortController();
    setTimeout(() => { ext.abort(); cutoff.abort(); }, 20);
    const err = await runMember(hang({ aborted: false }), "p", { hardCeilingMs: 5000 }, undefined, ext.signal, undefined, cutoff.signal).catch((e) => e);
    expect(err.kind).toBe("cancelled");
  });
});

describe("runMember on an aborted signal", () => {
  it("does not call ask when the signal is already aborted", async () => {
    let calls = 0;
    const m: CouncilMember = { id: "m", name: "m", async *ask() { calls++; yield "x"; } };
    const ctrl = new AbortController();
    ctrl.abort();
    const err = await runMember(m, "p", { hardCeilingMs: 5000 }, undefined, ctrl.signal).catch((e) => e);
    expect(err.kind).toBe("cancelled");
    expect(calls).toBe(0);
  });
});

describe("runMember cancel during timeout cleanup", () => {
  it("stays cancelled but carries the timeout that fired first", async () => {
    const ctrl = new AbortController();
    const m: CouncilMember = {
      id: "slow", name: "slow",
      async *ask(_p, s) {
        await new Promise<void>((r) => s.addEventListener("abort", () => r(), { once: true }));
        ctrl.abort(); // a stop arrives while the adapter is still cleaning up
        throw new MemberError("slow", "cancelled", "aborted");
      },
    };
    const err = await runMember(m, "p", { hardCeilingMs: 5000, firstOutputGraceMs: 20 }, undefined, ctrl.signal).catch((e) => e);
    expect(err).toMatchObject({ kind: "cancelled", timeoutReason: "no-output" });
  });
});
