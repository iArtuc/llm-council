import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

let h: MainHarness;
beforeEach(() => { h = createHarness(); });
afterEach(() => h.cleanup());

describe("main harness", () => {
  it("run(profile default nope) returns code 2 and writes nothing in the temp home", async () => {
    const r = await h.run(["profile", "default", "nope"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("no such profile: nope");
    expect(readdirSync(h.home)).toEqual([]);
    expect(existsSync(join(h.home, "profiles", ".default"))).toBe(false);
  });

  it("an argv args.ts rejects with process.exit(2) returns code 2 and its message", async () => {
    const r = await h.run(["q", "--quick", "--deadline", "5"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--deadline must be an integer 10..3600");
    expect(r.stdout).toBe("");
  });

  it("removes a SIGINT listener the run added", async () => {
    const before = process.listenerCount("SIGINT");
    const r = await h.run(["q", "--members", "claude,codex", "--rounds", "0"], {
      deps: { doctor: async (ids) => { process.on("SIGINT", () => {}); return ids.map((memberId) => ({ memberId, ok: false, error: "no" })); } },
    });
    expect(r.code).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("restores env, stdin, cwd and exitCode after any call", async () => {
    const snap = () => ({ env: { ...process.env }, stdin: process.stdin, cwd: process.cwd(), exitCode: process.exitCode });
    const before = snap();
    await h.run(["profile", "default", "nope"], { env: { COUNCIL_X: "1" }, cwd: h.home });
    expect(snap()).toEqual(before);
    expect(process.stdin).toBe(before.stdin);
  });

  it("a missing cwd rejects and still restores PATH, COUNCIL_HOME, stdin and the spies", async () => {
    const snap = () => ({ path: process.env.PATH, home: process.env.COUNCIL_HOME, stdin: process.stdin, cwd: process.cwd(),
      log: console.log, error: console.error, out: process.stdout.write, err: process.stderr.write, exit: process.exit });
    const before = snap();
    await expect(h.run(["log"], { cwd: join(h.home, "missing") })).rejects.toThrow(/ENOENT/);
    expect(snap()).toEqual(before);
    expect(process.stdin).toBe(before.stdin);
  });

  it("reads the default EOF stdin without the no-data wait", async () => {
    const t = Date.now();
    const r = await h.run(["q", "--members", "claude,codex", "--rounds", "0"]);
    expect(r.stderr).not.toContain("stdin had no data");
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
