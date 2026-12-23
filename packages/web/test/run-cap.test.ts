import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ACTIVE_RUNS } from "@council/engine";
import { buildApp } from "../src/app.js";

const realPath = process.env.PATH;
beforeAll(() => { process.env.PATH = "/nonexistent"; });
afterAll(() => { process.env.PATH = realPath; });

describe("web run cap", () => {
  it("counts runs still in preflight, so concurrent posts cannot overshoot MAX_ACTIVE_RUNS", async () => {
    // Preflight blocks until released and then reports every CLI missing, so no run ever spawns.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    let reached!: () => void;
    const allReached = new Promise<void>((r) => { reached = r; });
    const app = buildApp({
      policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")), // never the real account policy
      doctor: async (ids) => {
        if (++calls === MAX_ACTIVE_RUNS) reached();
        await gate;
        return ids.map((memberId) => ({ memberId, ok: false, error: "mock" })) as any;
      },
    });
    const post = () => app.inject({ method: "POST", url: "/run", payload: { question: "q", members: ["claude", "codex"] } });
    const inFlight = Array.from({ length: MAX_ACTIVE_RUNS }, post);
    await allReached;
    expect((await post()).statusCode).toBe(429);
    release();
    for (const res of await Promise.all(inFlight)) expect(res.statusCode).toBe(400); // mock doctor: NO_USABLE_MEMBERS
    expect((await post()).statusCode).not.toBe(429); // every refused start returned its slot
    await app.close();
  });

  it("a successful start keeps its slot: MAX_ACTIVE_RUNS active runs make the next POST a 429", async () => {
    const stop = new AbortController();
    const app = buildApp({
      policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")),
      doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })) as any,
      buildRoster: (() => []) as any,
      runCouncil: (async function* () { await new Promise<void>((r) => stop.signal.addEventListener("abort", () => r())); yield { type: "done", transcript: { outcome: "verdict" } }; }) as any,
      saveRun: (async () => ({ jsonPath: "", mdPath: "" })) as any,
    });
    const post = () => app.inject({ method: "POST", url: "/run", payload: { question: "q", members: ["claude", "codex"] } });
    for (let i = 0; i < MAX_ACTIVE_RUNS; i++) expect((await post()).statusCode).toBe(200);
    expect((await post()).statusCode).toBe(429);
    stop.abort();
    await app.close();
  });
});
