import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerResponse } from "node:http";
import { MAX_ACTIVE_RUNS, mockMember, MemberError, type CouncilMember } from "@council/engine";
import { buildApp } from "../src/app.js";
import { buildLifecycleFixture, stubTranscript } from "./fixtures/lifecycle-server.js";
import { missingReadiness, readyReadiness } from "./helpers/readiness.js";

// No member CLI may be reachable, whatever slips past the injected seams.
const realPath = process.env.PATH;
const realSave = process.env.COUNCIL_WEB_SAVE;
const realHome = process.env.COUNCIL_HOME;
beforeAll(() => { process.env.PATH = "/nonexistent"; });
afterAll(() => { process.env.PATH = realPath; });
beforeEach(() => { process.env.COUNCIL_WEB_SAVE = "1"; });
afterEach(() => {
  if (realSave === undefined) delete process.env.COUNCIL_WEB_SAVE; else process.env.COUNCIL_WEB_SAVE = realSave;
  if (realHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = realHome;
  vi.restoreAllMocks();
});

type Frame = { id: number; data: any };
const parseFrames = (text: string): Frame[] =>
  text.split("\n\n").slice(0, -1).filter((b) => /^id: /m.test(b)).map((b) => ({
    id: Number(/^id: (\d+)$/m.exec(b)![1]),
    data: JSON.parse(/^data: (.*)$/m.exec(b)![1]),
  }));

/** Read frames until `count` have arrived (or EOF when count is omitted). */
async function readFrames(res: Response, count?: number): Promise<Frame[]> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    if (count !== undefined && parseFrames(text).length >= count) break;
  }
  return parseFrames(text);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

type Mode = "complete" | "afterAbortSuccess" | "engineCancel" | "throw" | "noDone" | "doneThenThrow";

/** A scripted engine: two events, then a wait for release or abort, then the mode's ending. */
function stub(mode: Mode = "complete") {
  const gate = deferred();
  const stopped: boolean[] = [];
  const run = async function* (opts: any) {
    const signal: AbortSignal = opts.signal;
    yield { type: "stage_start", stage: "answer", members: ["claude", "codex"] };
    yield { type: "member_chunk", stage: "answer", memberId: "claude", text: "one" };
    await Promise.race([gate.promise, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
    stopped.push(signal.aborted);
    if (mode === "throw") throw new Error("engine exploded");
    yield { type: "member_chunk", stage: "answer", memberId: "codex", text: "two" };
    yield { type: "member_answer", stage: "answer", memberId: "claude", text: "answer" };
    if (mode === "noDone") return;
    const outcome = mode === "engineCancel" ? "cancelled" : signal.aborted && mode !== "afterAbortSuccess" ? "cancelled" : "verdict";
    yield { type: "done", transcript: stubTranscript(opts.runId, outcome) };
    if (mode === "doneThenThrow") throw new Error("engine exploded after done");
  };
  return { run, release: gate.resolve, stopped };
}

const okDoctor = async (ids: string[]) => ids.map((memberId) => ({ memberId, ok: true })) as any;
const payload = { question: "q", members: ["claude", "codex"] };

async function harness(opts: { heartbeatMs?: number; stallMs?: number; mode?: Mode; orphanMs?: number; saveRun?: any; useDefaultSave?: boolean } = {}) {
  const s = stub(opts.mode);
  const saves: unknown[] = [];
  const app = buildApp({
    policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")),
    doctor: okDoctor,
    buildRoster: (() => []) as any,
    runCouncil: s.run as any,
    ...(opts.useDefaultSave ? {} : { saveRun: opts.saveRun ?? (async (r: unknown) => { saves.push(r); return { jsonPath: "", mdPath: "" }; }) }),
    orphanMs: opts.orphanMs,
    heartbeatMs: opts.heartbeatMs ?? 60_000,
    stallMs: opts.stallMs,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const start = async () => {
    const r = await fetch(`${base}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    return { status: r.status, runId: (await r.json()).runId as string };
  };
  const events = (runId: string, lastEventId?: string, signal?: AbortSignal) =>
    fetch(`${base}/events/${runId}`, { headers: lastEventId === undefined ? {} : { "last-event-id": lastEventId }, signal });
  const cancel = (runId: string) => fetch(`${base}/cancel/${runId}`, { method: "POST" });
  return { ...s, saves, app, base, start, events, cancel };
}

describe("web run lifecycle over loopback", () => {
  it("never writes a heartbeat after the done frame ended the response", async () => {
    // Delay 'close' to model a client that has not flushed the done frame yet.
    const emit = ServerResponse.prototype.emit;
    vi.spyOn(ServerResponse.prototype, "emit").mockImplementation(function (this: ServerResponse, ev: any, ...a: any[]) {
      if (ev === "close") { setTimeout(() => emit.call(this, ev, ...a), 150); return true; }
      return emit.call(this, ev, ...a);
    } as any);
    const late: boolean[] = [];
    const write = ServerResponse.prototype.write;
    vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (this: ServerResponse, chunk: any, ...a: any[]) {
      if (String(chunk).startsWith(": heartbeat")) late.push(this.writableEnded);
      return (write as any).call(this, chunk, ...a);
    } as any);
    const h = await harness({ heartbeatMs: 10 });
    try {
      const { runId } = await h.start();
      h.release();
      await readFrames(await h.events(runId));
      await new Promise((r) => setTimeout(r, 100));
      expect(late).not.toContain(true);
    } finally { await h.app.close(); }
  });

  it("resumes after a severed response with the exact suffix, one done, EOF, then 204", async () => {
    const h = await harness();
    try {
      const { runId } = await h.start();
      const ctl = new AbortController();
      const first = await readFrames(await h.events(runId, undefined, ctl.signal), 2);
      expect(first.map((f) => f.id)).toEqual([1, 2]);
      ctl.abort();
      h.release();
      const rest = await readFrames(await h.events(runId, "2"));
      expect(rest.map((f) => f.id)).toEqual([3, 4, 5]);
      expect(rest.filter((f) => f.data.type === "done")).toHaveLength(1);
      expect(rest[2].data).toMatchObject({ type: "done", status: "completed" });
      expect((await h.events(runId, "5")).status).toBe(204);
    } finally { await h.app.close(); }
  });

  it("rejects malformed cursors, cursors ahead of the run, and unknown runs", async () => {
    const h = await harness();
    try {
      const { runId } = await h.start();
      for (const bad of ["abc", "-1", "01", "1.0"]) expect((await h.events(runId, bad)).status).toBe(400);
      expect((await h.events(runId, "999")).status).toBe(409);
      for (const res of [await h.events("run-unknown"), await h.cancel("run-unknown")]) {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "unknown run" });
      }
      h.release();
    } finally { await h.app.close(); }
  });

  it("a user cancel stops members, ends with cancelled/user, frees capacity and saves nothing", async () => {
    const h = await harness();
    try {
      const runs = [];
      for (let i = 0; i < MAX_ACTIVE_RUNS; i++) runs.push((await h.start()).runId);
      expect((await h.start()).status).toBe(429);
      const res = await h.cancel(runs[0]);
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true, status: "cancelling", reason: "user" });
      const frames = await readFrames(await h.events(runs[0]));
      expect(frames.filter((f) => f.data.type === "done")).toHaveLength(1);
      expect(frames[frames.length - 1].data).toMatchObject({ type: "done", status: "cancelled", reason: "user" });
      expect(h.stopped[0]).toBe(true);
      expect((await h.start()).status).toBe(200);
      expect(h.saves).toHaveLength(0);
      h.release();
    } finally { await h.app.close(); }
  });

  it("a success-shaped engine done after the abort is still one cancelled done and no save", async () => {
    const h = await harness({ mode: "afterAbortSuccess" });
    try {
      const { runId } = await h.start();
      await h.cancel(runId);
      const frames = await readFrames(await h.events(runId));
      expect(frames.filter((f) => f.data.type === "done")).toHaveLength(1);
      expect(frames[frames.length - 1].data).toMatchObject({ status: "cancelled", reason: "user" });
      expect(h.saves).toHaveLength(0);
    } finally { await h.app.close(); }
  });

  it("an unwatched run is aborted by the orphan timer and saves nothing", async () => {
    const h = await harness({ orphanMs: 20 });
    try {
      const { runId } = await h.start();
      await vi.waitFor(() => expect(h.stopped).toEqual([true]));
      const frames = await readFrames(await h.events(runId));
      expect(frames[frames.length - 1].data).toMatchObject({ type: "done", status: "cancelled", reason: "orphan" });
      expect(h.saves).toHaveLength(0);
      expect((await h.start()).status).toBe(200);
      h.release();
    } finally { await h.app.close(); }
  });

  it("an engine-reported cancel is reason engine and saves nothing", async () => {
    const h = await harness({ mode: "engineCancel" });
    try {
      const { runId } = await h.start();
      h.release();
      const frames = await readFrames(await h.events(runId));
      expect(frames[frames.length - 1].data).toMatchObject({ status: "cancelled", reason: "engine" });
      expect(h.saves).toHaveLength(0);
    } finally { await h.app.close(); }
  });

  it("completion saves once; a late cancel is a 200 done and a late subscriber replays every frame once", async () => {
    const h = await harness();
    try {
      const { runId } = await h.start();
      h.release();
      const live = await readFrames(await h.events(runId));
      const cancel = await h.cancel(runId);
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toEqual({ ok: true, status: "done" });
      const replay = await readFrames(await h.events(runId, "0"));
      expect(replay).toEqual(live);
      expect(replay.map((f) => f.id)).toEqual([1, 2, 3, 4, 5]);
      expect(h.saves).toHaveLength(1);
    } finally { await h.app.close(); }
  });

  it("with saving off nothing is saved; a failing save is logged once and the stream still completes", async () => {
    delete process.env.COUNCIL_WEB_SAVE;
    const off = await harness();
    try {
      const { runId } = await off.start();
      off.release();
      const frames = await readFrames(await off.events(runId));
      expect(frames[frames.length - 1].data).toMatchObject({ status: "completed" });
      expect(off.saves).toHaveLength(0);
    } finally { await off.app.close(); }

    process.env.COUNCIL_WEB_SAVE = "1";
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = await harness({ saveRun: async () => { throw new Error("disk full"); } });
    try {
      const { runId } = await bad.start();
      bad.release();
      const frames = await readFrames(await bad.events(runId));
      expect(frames.filter((f) => f.data.type === "done")).toHaveLength(1);
      expect(frames[frames.length - 1].data).toMatchObject({ status: "completed" });
      await vi.waitFor(() => expect(err).toHaveBeenCalledTimes(1));
    } finally { await bad.app.close(); }
  });

  it("a throwing engine and an engine that ends without done both end with a failed done", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const mode of ["throw", "noDone"] as const) {
      const h = await harness({ mode });
      try {
        const { runId } = await h.start();
        h.release();
        const frames = await readFrames(await h.events(runId));
        const last = frames[frames.length - 1].data;
        expect(last).toMatchObject({ type: "done", status: "failed" });
        expect(last.transcript.error).toBe("The council engine stopped unexpectedly.");
        expect(h.saves).toHaveLength(0);
      } finally { await h.app.close(); }
    }
  });

  it("an engine that throws after a success-shaped done fails and saves nothing; a won cancel stays cancelled", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const h = await harness({ mode: "doneThenThrow" });
    try {
      const { runId } = await h.start();
      h.release();
      const frames = await readFrames(await h.events(runId));
      expect(frames.filter((f) => f.data.type === "done")).toHaveLength(1);
      expect(frames[frames.length - 1].data).toMatchObject({ type: "done", status: "failed" });
      expect(h.saves).toHaveLength(0);
    } finally { await h.app.close(); }
    const c = await harness({ mode: "doneThenThrow" });
    try {
      const { runId } = await c.start();
      await c.cancel(runId);
      const frames = await readFrames(await c.events(runId));
      expect(frames[frames.length - 1].data).toMatchObject({ type: "done", status: "cancelled", reason: "user" });
      expect(c.saves).toHaveLength(0);
    } finally { await c.app.close(); }
  });

  it("skips heartbeats while the response needs drain and closes it once stalled past the grace", async () => {
    let stalled = false;
    Object.defineProperty(ServerResponse.prototype, "writableNeedDrain", { configurable: true, get: () => stalled });
    const beats: number[] = [];
    const write = ServerResponse.prototype.write;
    vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (this: ServerResponse, chunk: any, ...a: any[]) {
      if (String(chunk).startsWith(": heartbeat") && stalled) beats.push(1);
      return (write as any).call(this, chunk, ...a);
    } as any);
    const h = await harness({ heartbeatMs: 10, stallMs: 60 });
    try {
      const { runId } = await h.start();
      const res = await h.events(runId);
      const reader = res.body!.getReader();
      await reader.read();
      stalled = true;
      const ended = await Promise.race([
        (async () => { try { while (!(await reader.read()).done); } catch { /* destroyed */ } return true; })(),
        new Promise((r) => setTimeout(() => r(false), 2_000)),
      ]);
      expect(ended).toBe(true);
      expect(beats).toEqual([]);
      h.release();
    } finally {
      delete (ServerResponse.prototype as any).writableNeedDrain;
      await h.app.close();
    }
  });

  it("parseFrames ignores a trailing block until its blank line arrives", () => {
    expect(parseFrames('id: 1\ndata: {"a":1}\n\nid: 2\ndata: {"b"')).toEqual([{ id: 1, data: { a: 1 } }]);
  });

  it("the default saveRun writes exactly one json and one md under COUNCIL_HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "council-web-home-"));
    process.env.COUNCIL_HOME = home;
    const h = await harness({ useDefaultSave: true });
    try {
      const { runId } = await h.start();
      h.release();
      await readFrames(await h.events(runId));
      await vi.waitFor(() => {
        const files = readdirSync(join(home, "runs"));
        expect(files.filter((f) => f.endsWith(".json"))).toHaveLength(1);
        expect(files.filter((f) => f.endsWith(".md"))).toHaveLength(1);
      });
    } finally { await h.app.close(); }
  });

  it("fixture server serves the real page", async () => {
    const { app, saves } = buildLifecycleFixture({ stepMs: 5 });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    try {
      const page = await fetch(`${base}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Convene");
      expect((await fetch(`${base}/run-lifecycle.js`)).status).toBe(200);
      const start = await fetch(`${base}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const { runId } = await start.json();
      const frames = await readFrames(await fetch(`${base}/events/${runId}`));
      expect(frames.filter((f) => f.data.type === "done")).toHaveLength(1);
      expect(saves.count).toBe(1);
    } finally { await app.close(); }
  });
});

describe("web start with the real engine and stub members", () => {
  const QWEN_SKIP = { memberId: "local-qwen", reason: "qwen3.5:27b missing: not in /api/tags" };
  type Call = { member: string; stage: string };

  /** The real runCouncil over stub members that record every ask; readiness and doctor are stubs. */
  async function real(over: { readiness?: any; broken?: string[]; allBroken?: boolean; hold?: Promise<void>; anyPolicy?: any } = {}) {
    const ledger: Call[] = [];
    const saved: any[] = [];
    const home = mkdtempSync(join(tmpdir(), "council-web-home-"));
    process.env.COUNCIL_HOME = home;
    const mk = (id: string): CouncilMember => {
      const m = mockMember({
        id,
        respond: (p: string) => {
          ledger.push({ member: id, stage: /rank|ballot/i.test(p) ? "rank" : "answer" });
          if (over.allBroken || over.broken?.includes(id)) throw new MemberError(id, "exit", "down");
          return `answer from ${id}`;
        },
      });
      const hold = over.hold;
      if (!hold) return m;
      // Stays active until `hold` resolves (or the run aborts), so it keeps its capacity slot.
      return { ...m, async *ask(p: string, signal: AbortSignal, o?: any) {
        await Promise.race([hold, new Promise((r) => signal.addEventListener("abort", r, { once: true }))]);
        yield* m.ask(p, signal, o);
      } };
    };
    const app = buildApp({
      policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")),
      doctor: okDoctor, readiness: over.readiness ?? readyReadiness,
      buildRoster: ((ids: string[]) => ids.map(mk)) as any,
      saveRun: (async (r: unknown) => { saved.push(r); return { jsonPath: "", mdPath: "" }; }) as any,
      heartbeatMs: 60_000,
      ...(over.anyPolicy ? { anyPolicy: over.anyPolicy } : {}),
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const post = (members: string[], signal?: AbortSignal, startToken?: string) =>
      fetch(`${base}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "q", rounds: 0, members, startToken }), signal });
    const events = (runId: string) => fetch(`${base}/events/${runId}`);
    const cancelStart = (t: string) => fetch(`${base}/cancel-start/${t}`, { method: "POST" });
    return { app, base, post, events, cancelStart, ledger, saved, home };
  }
  /** Every slot is free: MAX_ACTIVE_RUNS held runs all start (a leaked reservation would 429 early), and one more is refused. */
  async function expectAllSlotsFree(h: Awaited<ReturnType<typeof real>>) {
    for (let i = 0; i < MAX_ACTIVE_RUNS; i++) expect((await h.post(["claude"])).status).toBe(200);
    expect((await h.post(["claude"])).status).toBe(429);
  }
  const TOKEN = "0123456789abcdef0123456789abcdef";
  const doneOf = (frames: Frame[]) => frames.filter((f) => f.data.type === "done");

  it("skips a missing local tag and streams a single-member answer", async () => {
    const h = await real({ readiness: missingReadiness });
    try {
      const res = await h.post(["local-qwen", "claude"]);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.skippedMembers).toEqual([QWEN_SKIP]);
      const done = doneOf(await readFrames(await h.events(body.runId)));
      expect(done).toHaveLength(1);
      expect(done[0].data.transcript.outcome).toBe("single_member_answer");
      expect(done[0].data.transcript.singleMemberAnswer.memberId).toBe("claude");
      expect(h.ledger).toEqual([{ member: "claude", stage: "answer" }]);
    } finally { await h.app.close(); }
  });
  it("one selected member runs the answer stage only, replays one done to a late subscriber and saves it", async () => {
    const h = await real();
    try {
      const { runId } = await (await h.post(["claude"])).json();
      const first = doneOf(await readFrames(await h.events(runId)));
      const late = doneOf(await readFrames(await h.events(runId)));
      expect(first).toHaveLength(1);
      expect(late).toHaveLength(1);
      expect(h.ledger.every((c) => c.stage === "answer")).toBe(true);
      await vi.waitFor(() => expect(h.saved).toHaveLength(1));
      expect(h.saved[0].members).toEqual(["claude"]);
    } finally { await h.app.close(); }
  });
  it("one usable opening among several is a single-member answer from answer-stage calls only", async () => {
    const h = await real({ broken: ["codex"] });
    try {
      const { runId } = await (await h.post(["claude", "codex"])).json();
      const done = doneOf(await readFrames(await h.events(runId)));
      expect(done).toHaveLength(1);
      expect(done[0].data.transcript.outcome).toBe("single_member_answer");
      expect(done[0].data.transcript.singleMemberAnswer.memberId).toBe("claude");
      expect(h.ledger.every((c) => c.stage === "answer")).toBe(true);
    } finally { await h.app.close(); }
  });
  it("saves the skip rows with the run", async () => {
    const h = await real({ readiness: missingReadiness });
    try {
      const body = await (await h.post(["local-qwen", "claude"])).json();
      await readFrames(await h.events(body.runId));
      await vi.waitFor(() => expect(h.saved).toHaveLength(1));
      expect(h.saved[0].skippedMembers).toEqual(body.skippedMembers);
    } finally { await h.app.close(); }
  });
  it("all dispatched members failing ends with one failed done", async () => {
    const h = await real({ allBroken: true });
    try {
      const { runId } = await (await h.post(["claude", "codex"])).json();
      const done = doneOf(await readFrames(await h.events(runId)));
      expect(done).toHaveLength(1);
      expect(done[0].data.transcript.outcome).toBe("failed");
    } finally { await h.app.close(); }
  });
  it("a POST destroyed during readiness aborts the probe, a late ready result starts and saves nothing, and the slot is reusable", async () => {
    const gate = deferred();
    const entered = deferred();
    let probeSignal: AbortSignal | undefined;
    let blocked = true;
    const readiness = async (ids: string[], o: { signal?: AbortSignal }) => {
      if (!blocked) return readyReadiness(ids);
      probeSignal = o.signal; entered.resolve();
      await gate.promise;
      return readyReadiness(ids);
    };
    const hold = deferred();
    const h = await real({ readiness, hold: hold.promise });
    try {
      const ac = new AbortController();
      const p = h.post(["claude", "local-qwen"], ac.signal).catch(() => undefined);
      await entered.promise;
      ac.abort();
      await p;
      await vi.waitFor(() => expect(probeSignal?.aborted).toBe(true));
      gate.resolve();
      await new Promise((r) => setImmediate(r));
      expect(h.ledger).toEqual([]);
      expect(h.saved).toEqual([]);
      blocked = false;
      await expectAllSlotsFree(h);
    } finally { hold.resolve(); await h.app.close(); }
  });
  it("a client gone while the policy check is pending probes nothing, starts nothing and frees the slot", async () => {
    const gate = deferred();
    const entered = deferred();
    let blocked = true;
    let probes = 0;
    const anyPolicy = async () => { if (blocked) { entered.resolve(); await gate.promise; } return false; };
    const hold = deferred();
    const h = await real({ anyPolicy, hold: hold.promise, readiness: async (ids: string[]) => { probes++; return readyReadiness(ids); } });
    try {
      const closed = deferred();
      h.app.server.once("connection", (sock) => sock.once("close", () => closed.resolve()));
      const ac = new AbortController();
      const p = h.post(["claude", "local-qwen"], ac.signal).catch(() => undefined);
      await entered.promise;
      ac.abort();
      await p;
      await closed.promise;
      gate.resolve();
      await new Promise((r) => setImmediate(r));
      expect(probes).toBe(0);
      expect(h.ledger).toEqual([]);
      blocked = false;
      await expectAllSlotsFree(h);
    } finally { hold.resolve(); await h.app.close(); }
  });
  it("a start cancelled by token during readiness never starts and frees the slot", async () => {
    const gate = deferred();
    const entered = deferred();
    let blocked = true;
    const readiness = async (ids: string[]) => { if (blocked) { entered.resolve(); await gate.promise; } return readyReadiness(ids); };
    const hold = deferred();
    const h = await real({ readiness, hold: hold.promise });
    try {
      const p = h.post(["claude", "local-qwen"], undefined, TOKEN);
      await entered.promise;
      expect((await h.cancelStart(TOKEN)).status).toBe(202);
      gate.resolve();
      const res = await p;
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("START_CANCELLED");
      expect(h.ledger).toEqual([]);
      blocked = false;
      await expectAllSlotsFree(h);
    } finally { hold.resolve(); await h.app.close(); }
  });
  it("a cancel-start that arrives before the POST refuses that start", async () => {
    const h = await real();
    try {
      expect((await h.cancelStart(TOKEN)).status).toBe(202);
      const res = await h.post(["claude"], undefined, TOKEN);
      expect(res.status).toBe(409);
      expect(h.ledger).toEqual([]);
    } finally { await h.app.close(); }
  });
  it("a cancel-start after registration cancels the run as a user cancel", async () => {
    const hold = deferred();
    const h = await real({ hold: hold.promise });
    try {
      const { runId } = await (await h.post(["claude"], undefined, TOKEN)).json();
      expect((await h.cancelStart(TOKEN)).status).toBe(202);
      const done = doneOf(await readFrames(await h.events(runId)));
      expect(done).toHaveLength(1);
      expect(done[0].data).toMatchObject({ status: "cancelled", reason: "user" });
      expect(h.saved).toEqual([]);
    } finally { hold.resolve(); await h.app.close(); }
  });
  it("rejects a malformed start token on both routes", async () => {
    const h = await real();
    try {
      for (const bad of ["short", "0123456789ABCDEF0123456789ABCDEF", 7]) {
        expect((await h.post(["claude"], undefined, bad as any)).status).toBe(400);
      }
      expect((await h.cancelStart("not-a-token")).status).toBe(400);
      expect(h.ledger).toEqual([]);
    } finally { await h.app.close(); }
  });
  it("the readiness-skip fixture scenario returns the qwen skip", async () => {
    const { app } = buildLifecycleFixture({ scenario: "readiness-skip" });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    try {
      const res = await fetch(`${base}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "q", members: ["local-qwen", "claude"] }) });
      expect(res.status).toBe(200);
      expect((await res.json()).skippedMembers).toEqual([QWEN_SKIP]);
    } finally { await app.close(); }
  });
});
