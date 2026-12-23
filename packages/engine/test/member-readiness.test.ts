import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { checkOrdinaryMembers, checkLocalReadiness, localCheckLine, parseOllamaCliHost, type LocalCheck } from "../src/index.js";

const lc = (id: string, over: Partial<LocalCheck> = {}): LocalCheck => ({
  memberId: id, tag: "qwen3.5:27b", private: false, endpoint: "http://127.0.0.1:1", cli: "ok", daemon: "reachable", install: "installed", ready: true, ...over,
});
const miss = (id: string) => lc(id, { install: "missing", ready: false, reason: "not in /api/tags" });
const sig = () => new AbortController().signal;

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = { OLLAMA_HOST: process.env.OLLAMA_HOST, COUNCIL_LOCAL_MODEL: process.env.COUNCIL_LOCAL_MODEL };
  delete process.env.COUNCIL_LOCAL_MODEL;
  process.env.OLLAMA_HOST = "http://127.0.0.1:1";
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

function stubs(over: { doctor?: (ids: string[]) => Promise<any>; readiness?: (ids: string[], o: any) => Promise<LocalCheck[]> } = {}) {
  const doctorCalls: string[][] = [];
  const readyCalls: string[][] = [];
  return {
    doctorCalls, readyCalls,
    deps: {
      doctor: async (ids: string[]) => { doctorCalls.push(ids); return over.doctor ? over.doctor(ids) : ids.map((memberId) => ({ memberId, ok: true })); },
      readiness: async (ids: string[], o: any) => { readyCalls.push(ids); return over.readiness ? over.readiness(ids, o) : ids.map((id) => lc(id)); },
    },
  };
}

describe("checkOrdinaryMembers", () => {
  it("dedupes in first-occurrence order", async () => {
    const s = stubs();
    const r = await checkOrdinaryMembers(["claude", "local-qwen", "claude", "codex"], s.deps, sig());
    expect(r.status === "checked" && r.checks.map((c) => c.memberId)).toEqual(["claude", "local-qwen", "codex"]);
    expect(s.doctorCalls).toEqual([["claude", "codex"]]);
  });
  it("runs readiness while doctor is pending, once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = stubs({ doctor: async (ids) => { await gate; return ids.map((memberId) => ({ memberId, ok: true })); } });
    const p = checkOrdinaryMembers(["claude", "local-qwen", "local-gemma"], s.deps, sig());
    await new Promise((r) => setTimeout(r, 10));
    expect(s.readyCalls).toEqual([["local-qwen", "local-gemma"]]);
    release();
    await p;
    expect(s.readyCalls).toHaveLength(1);
  });
  it("skips with the localCheckLine reason or the doctor error", async () => {
    const s = stubs({ doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: "not found" })), readiness: async (ids) => ids.map(miss) });
    const r = await checkOrdinaryMembers(["claude", "local-qwen"], s.deps, sig());
    expect(r.status === "checked" && r.skippedMembers).toEqual([
      { memberId: "claude", reason: "not found" },
      { memberId: "local-qwen", reason: localCheckLine(miss("local-qwen")).slice("local-qwen ".length) },
    ]);
  });
  it("does not read OLLAMA_HOST for hosted-only input", async () => {
    process.env.OLLAMA_HOST = "http://[";
    const r = await checkOrdinaryMembers(["claude"], stubs().deps, sig());
    expect(r.status === "checked" && r.usableMembers).toEqual(["claude"]);
  });
  it("refuses mixed input with a malformed OLLAMA_HOST before any probe", async () => {
    process.env.OLLAMA_HOST = "http://[";
    const s = stubs();
    const r = await checkOrdinaryMembers(["claude", "local-qwen"], s.deps, sig());
    let msg = "";
    try { parseOllamaCliHost("http://["); } catch (e) { msg = (e as Error).message; }
    expect(r).toEqual({ status: "config_invalid", message: msg });
    expect(s.doctorCalls).toEqual([]);
    expect(s.readyCalls).toEqual([]);
  });
  it("without readiness, does not read OLLAMA_HOST and probes all ids with doctor", async () => {
    process.env.OLLAMA_HOST = "http://[";
    const s = stubs();
    const r = await checkOrdinaryMembers(["claude", "local-qwen"], { doctor: s.deps.doctor }, sig());
    expect(r.status).toBe("checked");
    expect(s.doctorCalls).toEqual([["claude", "local-qwen"]]);
  });
  it("treats a missing doctor row as unavailable", async () => {
    const s = stubs({ doctor: async () => [{ memberId: "claude", ok: true }] });
    const r = await checkOrdinaryMembers(["claude", "codex"], s.deps, sig());
    expect(r.status === "checked" && r.skippedMembers).toEqual([{ memberId: "codex", reason: "unavailable" }]);
  });
  it("returns aborted for a pre-aborted signal with no probes", async () => {
    const s = stubs();
    const ac = new AbortController(); ac.abort();
    expect(await checkOrdinaryMembers(["claude", "local-qwen"], s.deps, ac.signal)).toEqual({ status: "aborted" });
    expect(s.doctorCalls).toEqual([]);
    expect(s.readyCalls).toEqual([]);
  });
  it("returns aborted when aborted during a blocked readiness that later resolves ready", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = stubs({ readiness: async (ids) => { await gate; return ids.map((id) => lc(id)); } });
    const ac = new AbortController();
    const p = checkOrdinaryMembers(["local-qwen"], s.deps, ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    release();
    expect(await p).toEqual({ status: "aborted" });
  });
  it("treats zero usable members as a checked result", async () => {
    const s = stubs({ doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false })), readiness: async (ids) => ids.map(miss) });
    const r = await checkOrdinaryMembers(["claude", "local-qwen"], s.deps, sig());
    expect(r.status === "checked" && r.usableMembers).toEqual([]);
    expect(r.status === "checked" && r.skippedMembers).toHaveLength(2);
  });
  it("lets the default-endpoint guard throw through", async () => {
    delete process.env.OLLAMA_HOST;
    await expect(checkOrdinaryMembers(["local-qwen"], { doctor: stubs().deps.doctor, readiness: checkLocalReadiness }, sig())).rejects.toThrow(/real Ollama/);
  });
});
