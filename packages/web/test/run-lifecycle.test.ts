import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// @ts-expect-error plain browser JS module, no types
import { createRunLifecycle } from "../public/run-lifecycle.js";

const START_UNCONFIRMED = "Could not confirm the start. The server may have received it.";
const STREAM_ENDED = "The run connection ended before a result was received.";

class FakeES {
  static all: FakeES[] = [];
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((m: { lastEventId: string; data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeES.all.push(this); }
  close() { this.closed = true; this.readyState = 2; }
  emitOpen() { this.readyState = 1; this.onopen?.(); }
  emitMessage(id: number | string, data: unknown) { this.onmessage?.({ lastEventId: String(id), data: typeof data === "string" ? data : JSON.stringify(data) }); }
  emitError(state: number) { this.readyState = state; this.onerror?.(); }
}

type Res = { ok: boolean; status: number; text: () => Promise<string> };
const res = (status: number, body: unknown): Res => ({
  ok: status >= 200 && status < 300, status,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
function deferred<T>() {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

function setup(handler: (url: string, init: any) => Promise<Res>) {
  const fetch = vi.fn((url: string, init: any) => handler(url, init));
  const states: any[] = [];
  const events: any[] = [];
  const localEnds = { count: 0 };
  const lc = createRunLifecycle({
    fetch, EventSource: FakeES, setTimeout, clearTimeout,
    onState: (s: any) => states.push(s), onEvent: (e: any) => events.push(e),
    onLocalEnd: () => localEnds.count++,
  });
  return { lc, fetch, states, events, localEnds, last: () => states[states.length - 1] };
}
const urls = (fetch: any) => fetch.mock.calls.map((c: any[]) => `${c[1].method} ${c[0]}`);

beforeEach(() => { vi.useFakeTimers(); FakeES.all = []; });
afterEach(() => { vi.useRealTimers(); });

describe("start", () => {
  it("a double submit before the start resolves sends one POST and opens one stream", async () => {
    const d = deferred<Res>();
    const { lc, fetch, last } = setup(() => d.promise);
    expect(lc.submit({})).toBe(true);
    expect(lc.submit({})).toBe(false);
    expect(last().phase).toBe("starting");
    expect(last().canConvene).toBe(false);
    d.resolve(res(200, { runId: "run-1" }));
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(urls(fetch)).toEqual(["POST /run"]);
    expect(FakeES.all.map((e) => e.url)).toEqual(["/events/run-1"]);
    expect(last().phase).toBe("connecting");
  });

  it("shows the server's error text, else HTTP <status>, and returns to idle", async () => {
    const a = setup(async () => res(400, { error: "select at least 2 members" }));
    a.lc.submit({});
    await flush();
    expect(a.last()).toMatchObject({ phase: "idle", error: "select at least 2 members", canConvene: true });
    const b = setup(async () => res(500, "oops"));
    b.lc.submit({});
    await flush();
    expect(b.last()).toMatchObject({ phase: "idle", error: "HTTP 500", canConvene: true });
  });

  it("network failure, 30 s timeout, and an unusable 2xx body are unconfirmed starts with no retry", async () => {
    const cases: Array<() => Promise<Res>> = [
      async () => { throw new TypeError("network"); },
      () => new Promise<Res>(() => {}),
      async () => res(200, {}),
      async () => res(200, "not json"),
    ];
    for (const h of cases) {
      const { lc, fetch, last } = setup(h);
      lc.submit({});
      await vi.advanceTimersByTimeAsync(30_000);
      expect(last()).toMatchObject({ phase: "idle", error: START_UNCONFIRMED, canConvene: true });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
});

describe("cancel", () => {
  it("cancel during starting aborts the POST, returns to idle and opens no stream", async () => {
    const signals: AbortSignal[] = [];
    const { lc, last } = setup((_url, init) => { signals.push(init.signal); return new Promise<Res>((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))); });
    lc.submit({});
    lc.cancel();
    await flush();
    expect(signals[0].aborted).toBe(true);
    expect(last()).toMatchObject({ phase: "idle", status: "Start request cancelled.", error: "", canConvene: true, canCancel: false });
    expect(FakeES.all).toEqual([]);
  });

  it("a late valid id from a fetch that ignores abort gets exactly one cancel and no stream, even pressed twice", async () => {
    const d = deferred<Res>();
    const { lc, fetch, last } = setup((url) => (url === "/run" ? d.promise : Promise.resolve(res(202, { ok: true }))));
    lc.submit({});
    lc.cancel();
    lc.cancel();
    d.resolve(res(200, { runId: "run-7" }));
    await flush();
    const token = JSON.parse(fetch.mock.calls[0][1].body).startToken;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(urls(fetch)).toEqual(["POST /run", `POST /cancel-start/${token}`, "POST /cancel/run-7"]);
    expect(FakeES.all).toEqual([]);
    expect(last().phase).toBe("idle");
  });

  it("cancel during starting cancels by start token even when the aborted POST never yields an id", async () => {
    const { lc, fetch } = setup((url, init) => (url === "/run"
      ? new Promise<Res>((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))))
      : Promise.resolve(res(202, { ok: true }))));
    lc.submit({ question: "q" });
    lc.cancel();
    await flush();
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent).toMatchObject({ question: "q", startToken: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(urls(fetch)).toEqual(["POST /run", `POST /cancel-start/${sent.startToken}`]);
  });

  it("each cancelled start gets its own token and its own late-id cancel", async () => {
    const a = deferred<Res>();
    const b = deferred<Res>();
    const { lc, fetch } = setup((url) => (url === "/run" ? (fetch.mock.calls.filter((c: any[]) => c[0] === "/run").length === 1 ? a.promise : b.promise) : Promise.resolve(res(202, { ok: true }))));
    lc.submit({}); lc.cancel();
    lc.submit({}); lc.cancel();
    a.resolve(res(200, { runId: "run-A" }));
    b.resolve(res(200, { runId: "run-B" }));
    await flush();
    const tokens = fetch.mock.calls.filter((c: any[]) => c[0] === "/run").map((c: any[]) => JSON.parse(c[1].body).startToken);
    expect(new Set(tokens).size).toBe(2);
    expect(urls(fetch)).toEqual(expect.arrayContaining([`POST /cancel-start/${tokens[0]}`, `POST /cancel-start/${tokens[1]}`, "POST /cancel/run-A", "POST /cancel/run-B"]));
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(FakeES.all).toEqual([]);
  });

  it("a failed or timed-out cancel can be retried", async () => {
    let mode: "net" | "hang" | "ok" = "net";
    const { lc, fetch, last } = setup(async (url) => {
      if (url === "/run") return res(200, { runId: "run-2" });
      if (mode === "net") throw new TypeError("network");
      if (mode === "hang") return new Promise<Res>(() => {});
      return res(202, { ok: true });
    });
    lc.submit({});
    await flush();
    lc.cancel();
    await flush();
    expect(last()).toMatchObject({ error: "Could not confirm cancellation. Try Cancel again.", canCancel: true });
    mode = "hang";
    lc.cancel();
    expect(last().status).toBe("Cancelling…");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(last()).toMatchObject({ error: "Could not confirm cancellation. Try Cancel again.", canCancel: true });
    mode = "ok";
    lc.cancel();
    await flush();
    expect(urls(fetch).filter((u: string) => u.startsWith("POST /cancel"))).toHaveLength(3);
    expect(last().canCancel).toBe(false);
    expect(last().error).toBe("");
  });

  it("a 404 on cancel ends tracking and closes the stream", async () => {
    const { lc, last, localEnds } = setup(async (url) => (url === "/run" ? res(200, { runId: "run-3" }) : res(404, { error: "unknown run" })));
    lc.submit({});
    await flush();
    lc.cancel();
    await flush();
    expect(last()).toMatchObject({ phase: "terminal", error: "The run is no longer available. Its outcome is unknown." });
    expect(FakeES.all[0].closed).toBe(true);
    expect(localEnds.count).toBe(1);
  });

  it("a done clears a stale cancellation error", async () => {
    const { lc, last } = setup(async (url) => { if (url === "/run") return res(200, { runId: "run-6" }); throw new TypeError("network"); });
    lc.submit({});
    await flush();
    lc.cancel();
    await flush();
    expect(last().error).toBe("Could not confirm cancellation. Try Cancel again.");
    FakeES.all[0].emitMessage(1, { type: "done", status: "completed" });
    expect(last()).toMatchObject({ phase: "terminal", status: "Run complete", error: "" });
  });

  it("a done already applied wins over a late cancel response", async () => {
    const c = deferred<Res>();
    const { lc, last } = setup((url) => (url === "/run" ? Promise.resolve(res(200, { runId: "run-4" })) : c.promise));
    lc.submit({});
    await flush();
    lc.cancel();
    FakeES.all[0].emitMessage(1, { type: "done", status: "cancelled", reason: "user" });
    const before = last();
    c.resolve(res(202, { ok: true }));
    await flush();
    expect(last()).toBe(before);
    expect(last()).toMatchObject({ phase: "terminal", status: "Run cancelled" });
  });
});

describe("stream", () => {
  async function running() {
    const s = setup(async () => res(200, { runId: "run-5" }));
    s.lc.submit({});
    await flush();
    const es = FakeES.all[FakeES.all.length - 1];
    es.emitOpen();
    return { ...s, es };
  }

  it("applies each id once and in order", async () => {
    const { events, es } = await running();
    es.emitMessage(1, { type: "a" });
    es.emitMessage(2, { type: "b" });
    es.emitMessage(2, { type: "b" });
    es.emitMessage(3, { type: "c" });
    expect(events.map((e) => e.type)).toEqual(["a", "b", "c"]);
  });

  it("reconnecting on CONNECTING, running again on the next message", async () => {
    const { es, last } = await running();
    expect(last().phase).toBe("running");
    es.emitError(0);
    expect(last()).toMatchObject({ phase: "reconnecting", status: "Connection lost. Reconnecting…" });
    es.emitMessage(1, { type: "a" });
    expect(last()).toMatchObject({ phase: "running", status: "" });
  });

  it("a closed stream, a gap or a malformed frame is a local terminal that keeps results", async () => {
    const bad: Array<(es: FakeES) => void> = [
      (es) => es.emitError(2),
      (es) => { es.emitMessage(1, { type: "a" }); es.emitMessage(3, { type: "c" }); },
      (es) => es.emitMessage(1, []),
      (es) => es.emitMessage(1, { type: 1 }),
      (es) => es.emitMessage(1, "not json"),
    ];
    for (const f of bad) {
      const { es, last, localEnds } = await running();
      f(es);
      expect(last()).toMatchObject({ phase: "terminal", error: STREAM_ENDED, canConvene: true });
      expect(es.closed).toBe(true);
      expect(localEnds.count).toBe(1);
    }
  });

  it("a missing, zero, negative or non-canonical id is a stream error, not a duplicate", async () => {
    for (const id of ["", "0", "-1", "01", "1.0", " 1"]) {
      const { es, last, events } = await running();
      es.emitMessage(id, { type: "a" });
      expect(last()).toMatchObject({ phase: "terminal", error: STREAM_ENDED });
      expect(events).toEqual([]);
    }
  });

  it("a done is not a local end", async () => {
    const { es, localEnds } = await running();
    es.emitMessage(1, { type: "done", status: "completed" });
    expect(localEnds.count).toBe(0);
  });

  it("a stale stream closes itself and never reaches onEvent", async () => {
    const { lc, events, es } = await running();
    es.emitMessage(1, { type: "done", status: "completed" });
    expect(lc.state.phase).toBe("terminal");
    expect(lc.submit({})).toBe(true);
    es.closed = false;
    es.emitMessage(1, { type: "late" });
    expect(es.closed).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["done"]);
  });

  it("maps each cancelled reason to its status text", async () => {
    const texts: Record<string, string> = {
      user: "Run cancelled",
      orphan: "Run stopped after five minutes without a connection",
      engine: "Council cancelled the run",
    };
    for (const [reason, text] of Object.entries(texts)) {
      const { es, last } = await running();
      es.emitMessage(1, { type: "done", status: "cancelled", reason });
      expect(last()).toMatchObject({ phase: "terminal", status: text });
      expect(es.closed).toBe(true);
    }
  });
});

describe("skipped members", () => {
  const SKIP = [{ memberId: "local-qwen", reason: "qwen3.5:27b missing" }];
  it("a 200 exposes them, a reconnect keeps them, and the next accepted start replaces them", async () => {
    let body: unknown = { runId: "run-1", skippedMembers: SKIP };
    const { lc, last } = setup(async () => res(200, body));
    lc.submit({});
    await flush();
    expect(last().skippedMembers).toEqual(SKIP);
    FakeES.all[0].emitOpen();
    FakeES.all[0].emitError(0);
    expect(last().phase).toBe("reconnecting");
    expect(last().skippedMembers).toEqual(SKIP);
    FakeES.all[0].emitMessage(1, { type: "done", status: "completed" });
    body = { runId: "run-2", skippedMembers: [] };
    lc.submit({});
    await flush();
    expect(last().skippedMembers).toEqual([]);
  });
  it("a refused start with skippedMembers shows its error and them; one without keeps the previous list", async () => {
    let r = res(400, { code: "NO_USABLE_MEMBERS", error: "No usable council members.", skippedMembers: SKIP });
    const { lc, last } = setup(async () => r);
    lc.submit({});
    await flush();
    expect(last()).toMatchObject({ phase: "idle", error: "No usable council members.", skippedMembers: SKIP });
    r = res(500, { error: "Could not start the council." });
    lc.submit({});
    await flush();
    expect(last()).toMatchObject({ error: "Could not start the council.", skippedMembers: SKIP });
  });
});
