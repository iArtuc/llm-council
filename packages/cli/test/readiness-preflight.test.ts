import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { LocalCheck, mockMember } from "@council/engine";
import { createHarness, MainHarness } from "./helpers/main-harness.js";
import { realDeps, RunDeps } from "../src/run.js";

const miss = (id: string): LocalCheck => ({
  memberId: id, tag: "qwen3.5:27b", private: false, endpoint: "http://127.0.0.1:1", cli: "ok", daemon: "reachable", install: "missing", ready: false, reason: "not in /api/tags",
});
const ready = (id: string): LocalCheck => ({ ...miss(id), install: "installed", ready: true, reason: undefined });

let h: MainHarness;
beforeEach(() => { h = createHarness(); });
afterEach(() => h.cleanup());

function setup(over: Partial<RunDeps> = {}) {
  const rosters: string[][] = [];
  const asks: string[] = [];
  const doctorCalls: string[][] = [];
  const deps: Partial<RunDeps> = {
    roster: (ids) => { rosters.push(ids); return ids.map((id) => mockMember({ id, respond: () => { asks.push(id); return `answer from ${id}`; } })); },
    doctor: async (ids) => { doctorCalls.push(ids); return ids.map((memberId) => ({ memberId, ok: true })); },
    readiness: async (ids) => ids.map(miss),
    ...over,
  };
  return { deps, rosters, asks, doctorCalls };
}
const args = (...a: string[]) => ["q", "--rounds", "0", "--no-save", ...a];

describe("run preflight readiness", () => {
  it("skips a missing local member with the same line and runs the rest", async () => {
    const s = setup();
    const r = await h.run(args("--members", "claude,local-qwen"), { deps: s.deps });
    expect(r.stderr).toMatch(/Skipped local-qwen: qwen3\.5:27b missing/);
    expect(s.rosters).toEqual([["claude"]]);
    expect(r.code).toBe(0);
  });
  it("fails when the only local member is missing", async () => {
    const s = setup();
    const r = await h.run(args("--members", "local-qwen"), { deps: s.deps });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("no working member CLIs");
    expect(s.rosters).toEqual([]);
    expect(s.asks).toEqual([]);
  });
  it("exits 2 on an unparseable OLLAMA_HOST only when a local member is selected", async () => {
    const env = { OLLAMA_HOST: "ftp://x" };
    const a = setup();
    expect((await h.run(args("--members", "local-qwen"), { deps: a.deps, env })).code).toBe(2);
    expect(a.rosters).toEqual([]);
    let called = 0;
    const b = setup({ readiness: async (ids) => { called++; return ids.map(ready); } });
    expect((await h.run(args("--members", "claude"), { deps: b.deps, env })).code).toBe(0);
    expect(called).toBe(0);
  });
  it("starts readiness before the hosted probe finishes", async () => {
    const order: string[] = [];
    const wait = () => new Promise((r) => setTimeout(r, 200));
    const s = setup({
      doctor: async (ids) => { order.push("doctor-start"); await wait(); order.push("doctor-end"); return ids.map((memberId) => ({ memberId, ok: true })); },
      readiness: async (ids) => { order.push("ready-start"); await wait(); order.push("ready-end"); return ids.map(ready); },
    });
    await h.run(args("--members", "claude,local-qwen"), { deps: s.deps });
    expect(order.indexOf("ready-start")).toBeLessThan(order.indexOf("doctor-end"));
  });
  it("without readiness in deps the doctor stub gets both ids, as before", async () => {
    const s = setup({ readiness: undefined });
    await h.run(args("--members", "claude,local-qwen"), { deps: s.deps });
    expect(s.doctorCalls).toEqual([["claude", "local-qwen"]]);
  });
  it("wires the real readiness in realDeps", () => { expect(realDeps.readiness).toBeDefined(); });
});
