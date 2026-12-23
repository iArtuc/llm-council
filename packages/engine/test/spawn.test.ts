import { describe, it, expect, afterEach } from "vitest";
import { spawnStream, _resetSemaphore, killAllMembers } from "../src/adapters/spawn.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemberError } from "../src/types.js";

async function drain(gen: AsyncIterable<string>): Promise<string> {
  let s = "";
  for await (const c of gen) s += c;
  return s;
}

describe("spawnStream", () => {
  afterEach(() => {
    // Restore semaphore to default capacity after each test.
    _resetSemaphore();
  });

  it("runs in the given cwd, else the current one", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "spawn-cwd-")));
    const ctrl = new AbortController();
    expect(await drain(spawnStream("m", "/bin/pwd", [], ctrl.signal, undefined, undefined, tmp))).toBe(`${tmp}\n`);
    expect(realpathSync((await drain(spawnStream("m", "/bin/pwd", [], ctrl.signal))).trim())).toBe(realpathSync(process.cwd()));
  });

  it("streams stdout chunks", async () => {
    const ctrl = new AbortController();
    const out = await drain(spawnStream("m", "node", ["-e", "process.stdout.write('hi there')"], ctrl.signal));
    expect(out).toBe("hi there");
  });

  it("throws MemberError(exit) on nonzero exit with stderr captured", async () => {
    const ctrl = new AbortController();
    const gen = spawnStream("m", "node", ["-e", "process.stderr.write('boom'); process.exit(3)"], ctrl.signal);
    await expect(drain(gen)).rejects.toMatchObject({ kind: "exit", raw: expect.stringContaining("boom") });
  });

  it("kills the process group on abort", async () => {
    const ctrl = new AbortController();
    const gen = spawnStream("m", "node", ["-e", "setTimeout(()=>{}, 10000)"], ctrl.signal);
    const p = drain(gen);
    setTimeout(() => ctrl.abort(), 50);
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
  });

  it("calls onSpawn only once a slot is held, and never when aborted while queued", async () => {
    _resetSemaphore(1);
    const spawned: string[] = [];
    const held = drain(spawnStream("m", "node", ["-e", "setTimeout(()=>{}, 200)"], new AbortController().signal, undefined, () => spawned.push("a")));
    const queued = new AbortController();
    const p = drain(spawnStream("m", "node", ["-e", "1"], queued.signal, undefined, () => spawned.push("b")));
    const next = drain(spawnStream("m", "node", ["-e", "1"], new AbortController().signal, undefined, () => spawned.push("c")));
    await new Promise((r) => setTimeout(r, 20));
    expect(spawned).toEqual(["a"]);
    queued.abort();
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
    await held;
    await next;
    expect(spawned).toEqual(["a", "c"]);
  });

  it("abort while queued on the semaphore never spawns the process", async () => {
    _resetSemaphore(1);
    const holder = new AbortController();
    const held = drain(spawnStream("m", "node", ["-e", "setTimeout(()=>{}, 300)"], holder.signal));
    const queued = new AbortController();
    const started = Date.now();
    // Would run 10s if it spawned after the abort (the abort listener never fires).
    const p = drain(spawnStream("m", "node", ["-e", "setTimeout(()=>{}, 10000)"], queued.signal));
    queued.abort();
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
    expect(Date.now() - started).toBeLessThan(3000);
    await held;
  });

  it("abort while queued rejects at once, without waiting for a free slot", async () => {
    _resetSemaphore(1);
    const holder = new AbortController();
    const held = drain(spawnStream("m", "node", ["-e", "setTimeout(()=>{}, 1500)"], holder.signal));
    const queued = new AbortController();
    const p = drain(spawnStream("m", "node", ["-e", "process.stdout.write('late')"], queued.signal));
    await new Promise((r) => setTimeout(r, 20));
    const started = Date.now();
    queued.abort();
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
    expect(Date.now() - started).toBeLessThan(500);
    // The abandoned waiter must not eat the slot: a later spawn still runs once the holder exits.
    await held;
    const after = await drain(spawnStream("m", "node", ["-e", "process.stdout.write('ok')"], new AbortController().signal));
    expect(after).toBe("ok");
  });

  it("a CLI that exits without reading a large stdin fails as exit, not an uncaught EPIPE", async () => {
    const gen = spawnStream("m", "node", ["-e", "process.exit(2)"], new AbortController().signal, "x".repeat(4_000_000));
    await expect(drain(gen)).rejects.toMatchObject({ kind: "exit" });
  });

  it("keeps only the tail of a chatty CLI's stderr", async () => {
    const ctrl = new AbortController();
    const gen = spawnStream("m", "node", ["-e", "process.stderr.write('x'.repeat(100000) + 'END'); process.exitCode = 1"], ctrl.signal);
    const err = await drain(gen).catch((e) => e);
    expect(err.raw.length).toBeLessThanOrEqual(8192);
    expect(err.raw.endsWith("END")).toBe(true);
  });

  it("semaphore: all N processes complete even when N > cap", async () => {
    // Set a low cap to ensure queuing behavior is exercised.
    _resetSemaphore(2);
    const N = 5;
    const ctrls = Array.from({ length: N }, () => new AbortController());
    // Each node process echoes a unique index and exits.
    const promises = ctrls.map((ctrl, i) =>
      drain(spawnStream("m", "node", ["-e", `process.stdout.write('${i}')`], ctrl.signal))
    );
    const results = await Promise.all(promises);
    // All N should have completed successfully with their expected output.
    expect(results).toEqual(ctrls.map((_, i) => String(i)));
  });

  it("killAllMembers SIGKILLs live members that ignore SIGTERM", async () => {
    const ctrl = new AbortController();
    const gen = spawnStream("m", "node", ["-e", "process.on('SIGTERM',()=>{}); process.stdout.write('up\\n'); setTimeout(()=>{}, 10000)"], ctrl.signal);
    const it = gen[Symbol.asyncIterator]();
    await it.next(); // child is running
    const started = Date.now();
    killAllMembers();
    await expect(it.next()).rejects.toMatchObject({ kind: "exit" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("after an abort, a helper that outlives the CLI stays tracked for the exit hook", async () => {
    const ctrl = new AbortController();
    // The CLI starts a SIGTERM-ignoring helper with its own (closed) stdio, prints its pid, then dies on SIGTERM.
    const cli = "const h=require('child_process').spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setTimeout(()=>{},10000)\"],{stdio:'ignore'});process.stdout.write(h.pid+'\\n');setTimeout(()=>{},10000)";
    const it = spawnStream("m", "node", ["-e", cli], ctrl.signal)[Symbol.asyncIterator]();
    const helper = Number((await it.next()).value);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive(helper)).toBe(true);
    await new Promise((r) => setTimeout(r, 500)); // let the helper install its SIGTERM handler
    ctrl.abort();
    await expect(it.next()).rejects.toMatchObject({ kind: "cancelled" }); // the CLI itself closed
    expect(alive(helper)).toBe(true); // still inside the 2s SIGKILL grace
    killAllMembers(); // a hard exit now must still reach the helper
    // Signal 0 still succeeds until the orphaned helper is reaped, so poll briefly.
    for (let i = 0; i < 20 && alive(helper); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(helper)).toBe(false);
  });
});
