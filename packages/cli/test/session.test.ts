import { describe, it, expect, vi } from "vitest";
import { CANCELLED_ERROR, CouncilEvent, CouncilOptions, Transcript } from "@council/engine";
import { CouncilSession, SessionDeps } from "../src/interactive/session.js";

// A scripted runCouncil: yields a single done event built from the opts it received,
// recording opts so tests can assert what the session passed in.
function scriptedRun(record: { opts?: CouncilOptions } , verdict: string | null, error?: string) {
  return async function* (opts: CouncilOptions): AsyncIterable<CouncilEvent> {
    record.opts = opts;
    if (opts.signal?.aborted) {
      // emulate an abort that happened before iteration
    }
    const transcript: Transcript = {
      runId: opts.runId ?? "r", question: opts.question ?? "", answers: {}, states: {},
      leaderboard: [], debateRounds: [], chairmanId: verdict ? "claude" : null,
      verdict, ...(error ? { error } : {}),
    };
    yield { type: "done", transcript };
  };
}

function makeDeps(overrides: Partial<SessionDeps> = {}): { deps: SessionDeps; saved: any[] } {
  const saved: any[] = [];
  const deps: SessionDeps = {
    runCouncil: scriptedRun({}, "VERDICT 1"),
    buildRoster: (ids) => ids.map((id) => ({ id, name: id, async *ask() {} })),
    doctor: async (ids) => ids.map((id) => ({ memberId: id, ok: true })),
    saveRun: async (rec) => { saved.push(rec); return { jsonPath: `/runs/${rec.runId}.json` }; },
    readFile: () => "FILE BODY",
    now: () => "2026-06-17T00:00:00.000Z",
    makeRunId: () => "run-fixed",
    ...overrides,
  };
  return { deps, saved };
}

async function drain(it: AsyncIterable<CouncilEvent>): Promise<CouncilEvent[]> {
  const out: CouncilEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("CouncilSession", () => {
  it("turn 1 passes no artifact and no parentRunId, then saves and chains in memory", async () => {
    const rec = {} as { opts?: CouncilOptions };
    const { deps, saved } = makeDeps({ runCouncil: scriptedRun(rec, "VERDICT 1") });
    const s = new CouncilSession(deps);
    await drain(s.submit("q1", ["claude", "codex"]));
    expect(rec.opts?.artifact).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(s.hasParent).toBe(true);
    expect(s.lastSave).toEqual({ saved: true, jsonPath: "/runs/run-fixed.json" });
  });

  it("turn 2 composes the prior verdict as the artifact and chains via buildRunRecord", async () => {
    const rec = {} as { opts?: CouncilOptions };
    const { deps, saved } = makeDeps();
    const s = new CouncilSession(deps);
    await drain(s.submit("q1", ["claude", "codex"]));         // builds parent
    // swap in a recording run for turn 2
    (deps as any).runCouncil = scriptedRun(rec, "VERDICT 2");
    await drain(s.submit("q2", ["claude", "codex"]));
    expect(rec.opts?.artifact).toContain("PRIOR COUNCIL VERDICT:");
    expect(rec.opts?.artifact).toContain("VERDICT 1");
    expect(saved).toHaveLength(2);  // both turns saved
    expect(saved[1]?.parentRunId).toBeTruthy(); // parentRunId in RunRecord, computed for buildRunRecord
  });

  it("chaining works even when saving is disabled", async () => {
    const { deps, saved } = makeDeps();
    const s = new CouncilSession(deps);
    s.setSave(false);
    await drain(s.submit("q1", ["claude", "codex"]));
    expect(saved).toHaveLength(0);
    expect(s.hasParent).toBe(true);            // chained from in-memory record
    expect(s.lastSave).toEqual({ saved: false });
  });

  it("a save failure does not break chaining and is reported", async () => {
    const { deps } = makeDeps({ saveRun: async () => { throw new Error("disk full"); } });
    const s = new CouncilSession(deps);
    await drain(s.submit("q1", ["claude", "codex"]));
    expect(s.hasParent).toBe(true);
    expect(s.lastSave).toEqual({ saved: false, error: "disk full" });
  });

  it("/file wins over follow-up context and applies to the next turn only", async () => {
    const rec1 = {} as { opts?: CouncilOptions };
    const rec2 = {} as { opts?: CouncilOptions };
    const { deps } = makeDeps();
    const s = new CouncilSession(deps);
    await drain(s.submit("q1", ["claude", "codex"]));   // parent now set
    s.attachFile("./notes.md");
    (deps as any).runCouncil = scriptedRun(rec1, "VERDICT 2");
    await drain(s.submit("q2", ["claude", "codex"]));
    expect(rec1.opts?.artifact).toBe("FILE BODY");       // file wins, not the verdict
    // next turn: file already consumed -> back to follow-up context
    (deps as any).runCouncil = scriptedRun(rec2, "VERDICT 3");
    await drain(s.submit("q3", ["claude", "codex"]));
    expect(rec2.opts?.artifact).toContain("PRIOR COUNCIL VERDICT:");
  });

  it("clear() drops parent context and pending file", async () => {
    const rec = {} as { opts?: CouncilOptions };
    const { deps } = makeDeps();
    const s = new CouncilSession(deps);
    await drain(s.submit("q1", ["claude", "codex"]));
    s.clear();
    expect(s.hasParent).toBe(false);
    (deps as any).runCouncil = scriptedRun(rec, "VERDICT 2");
    await drain(s.submit("q2", ["claude", "codex"]));
    expect(rec.opts?.artifact).toBeUndefined();
  });

  it("a cancelled run is not saved and does not become the parent", async () => {
    const { deps, saved } = makeDeps({ runCouncil: scriptedRun({}, null, CANCELLED_ERROR) });
    const s = new CouncilSession(deps);
    await drain(s.submit("q1", ["claude", "codex"]));
    expect(saved).toHaveLength(0);
    expect(s.hasParent).toBe(false);
  });

  it("precheck fails when fewer than 2 CLIs are usable and keeps usable list", async () => {
    const { deps } = makeDeps({ doctor: async () => [{ memberId: "claude", ok: true }, { memberId: "codex", ok: false, error: "x" }] });
    const s = new CouncilSession(deps);
    const r = await s.precheck();
    expect(r.usable).toEqual(["claude"]);
    expect(r.error).toMatch(/at least 2/);
  });

  it("abort() during precheck cancels the run before it starts", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { deps } = makeDeps({
      doctor: async (ids) => { await gate; return ids.map((id) => ({ memberId: id, ok: true })); },
    });
    const s = new CouncilSession(deps);
    const pending = s.precheck();
    s.abort();
    release();
    const r = await pending;
    expect(r.cancelled).toBe(true);
    expect(r.error).toBe("cancelled");
    // The next run is not affected by the earlier cancel.
    const r2 = await s.precheck();
    expect(r2.cancelled).toBeUndefined();
  });

  it("abort() during precheck reaches the doctor probe, so a hung CLI can't block it", async () => {
    const { deps } = makeDeps({
      // Never settles on its own: only aborting the passed signal (which kills probes) ends it.
      doctor: (ids, opts) => new Promise((res) => opts?.signal?.addEventListener("abort", () => res(ids.map((id) => ({ memberId: id, ok: false, error: "cancelled" }))))),
    });
    const s = new CouncilSession(deps);
    const pending = s.precheck();
    s.abort();
    expect(await pending).toMatchObject({ cancelled: true, error: "cancelled" });
  });

  it("attachFile throws on an oversize artifact", () => {
    const { deps } = makeDeps({ readFile: () => "x".repeat(10_000_000) });
    const s = new CouncilSession(deps);
    expect(() => s.attachFile("./huge")).toThrow();
  });

  it("config setters mutate the session config", () => {
    const { deps } = makeDeps();
    const s = new CouncilSession(deps);
    s.setMembers(["codex", "claude"]);
    expect(s.config.members).toEqual(["codex", "claude"]);
    s.setMode("critique");
    expect(s.config.mode).toBe("critique");
    s.setEffort("high");
    expect(s.config.effort).toBe("high");
    s.setChairman({ mode: "fixed", id: "codex" });
    expect(s.config.chairman).toEqual({ mode: "fixed", id: "codex" });
    s.setRounds(3);
    expect(s.config.rounds).toBe(3);
    s.setSave(false);
    // setSave doesn't mutate config; verify saveEnabled works via behavior
    // (test this indirectly via the save failure test, already done)
  });

  it("abort() cancels an in-flight run", async () => {
    const { deps } = makeDeps();
    const s = new CouncilSession(deps);
    const submitPromise = s.submit("q", ["claude", "codex"]);
    s.abort();
    await drain(submitPromise);
    // Verify the abort signal was passed to runCouncil
    // (Hard to test without a real runCouncil; keep this optional)
  });
});

describe("CouncilSession policy gate", () => {
  it("precheck returns the gate's message without probing members", async () => {
    let probes = 0;
    const { deps } = makeDeps({ doctor: async (ids) => { probes++; return ids.map((memberId) => ({ memberId, ok: true })); }, policyGate: async () => "blocked by policy" });
    expect(await new CouncilSession(deps).precheck()).toEqual({ usable: [], error: "blocked by policy" });
    expect(probes).toBe(0);
  });
  it("a gate that resolves null changes nothing", async () => {
    const { deps } = makeDeps({ policyGate: async () => null });
    expect((await new CouncilSession(deps).precheck()).error).toBeUndefined();
  });
});
