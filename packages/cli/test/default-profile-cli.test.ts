import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRunRecord, saveRun } from "@council/engine";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

let h: MainHarness;
let home: string;
const council = async (args: string[]) => { const r = await h.run(args); return { ...r, status: r.code }; };
const skipped = (stderr: string) => [...stderr.matchAll(/^Skipped (\S+):/gm)].map((m) => m[1]);
const PREFLIGHT = "Council failed: no working member CLIs";

beforeEach(() => { h = createHarness(); home = h.home; });
afterEach(() => h.cleanup());

describe("council profile default", () => {
  it("set, show, clear", async () => {
    expect((await council(["profile", "save", "fast", "--members", "claude,codex", "--effort", "low"])).status).toBe(0);
    const set = await council(["profile", "default", "fast"]);
    expect([set.status, set.stdout.trim()]).toEqual([0, "default profile: fast"]);
    expect((await council(["profile", "default"])).stdout.trim()).toBe("default profile: fast");
    expect((await council(["profile", "default", "--clear"])).stdout.trim()).toBe("default profile cleared");
    expect((await council(["profile", "default"])).stdout.trim()).toBe("no default profile");
  });
  it("a missing profile exits 2 and writes nothing", async () => {
    const r = await council(["profile", "default", "nope"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("no such profile: nope");
    expect(existsSync(join(home, "profiles", ".default"))).toBe(false);
  });
  it("a wrong-typed stored profile is refused as default and exits 2 on runs", async () => {
    mkdirSync(join(home, "profiles"), { recursive: true });
    writeFileSync(join(home, "profiles", "bad.json"), JSON.stringify({ name: "bad", savedAt: "t", members: "claude" }));
    const set = await council(["profile", "default", "bad"]);
    expect(set.status).toBe(2);
    expect(set.stderr).toContain("no such profile: bad");
    writeFileSync(join(home, "profiles", ".default"), "bad\n");
    const r = await council(["q"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("invalid default profile; run 'council profile default --clear'");
  });
  it("name together with --clear exits 2", async () => {
    expect((await council(["profile", "default", "x", "--clear"])).status).toBe(2);
  });
});

describe("default profile on runs", () => {
  beforeEach(async () => {
    await council(["profile", "save", "fast", "--members", "claude,codex", "--effort", "low"]);
    await council(["profile", "default", "fast"]);
  });
  it("applies its members; --members wins; --no-profile ignores it", async () => {
    const a = await council(["q", "--json"]);
    expect(a.status).toBe(1);
    expect(a.stderr).toContain(PREFLIGHT);
    expect(skipped(a.stderr).sort()).toEqual(["claude", "codex"]);
    expect(skipped((await council(["q", "--members", "gemini"])).stderr)).toEqual(["gemini"]);
    expect(skipped((await council(["q", "--no-profile"])).stderr)).toHaveLength(4);
  });
  it("--profile and --no-profile together exit 2; a missing --profile exits 2", async () => {
    expect((await council(["q", "--profile", "x", "--no-profile"])).status).toBe(2);
    const r = await council(["q", "--profile", "missing"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("profile 'missing' not found");
  });
  it("a typed positional mode beats the profile's mode", async () => {
    await council(["profile", "save", "crit", "--mode", "critique"]);
    await council(["profile", "default", "crit"]);
    const r = await council(["decide", "q"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(PREFLIGHT);
    expect(r.stderr).not.toContain("critique mode requires an artifact");
    expect((await council(["q"])).stderr).toContain("critique mode requires an artifact");
  });
  it("follow keeps the parent's mode", async () => {
    await council(["profile", "save", "crit", "--mode", "critique"]);
    await council(["profile", "default", "crit"]);
    const saved = process.env.COUNCIL_HOME;
    process.env.COUNCIL_HOME = home;
    try {
      await saveRun(buildRunRecord(
        { runId: "parent", question: "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [] },
        { timestamp: "2026-12-01T00:00:00.000Z", mode: "decide", effort: "low", members: ["claude"] },
      ));
    } finally { if (saved === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = saved; }
    const r = await council(["follow", "why?", "--run", "parent"]);
    expect(r.stderr).not.toContain("critique mode requires an artifact");
    expect(r.stderr).toContain(PREFLIGHT);
  });
  it("a stale pointer exits 2 before any probe", async () => {
    writeFileSync(join(home, "profiles", ".default"), "gone");
    const r = await council(["q"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("invalid default profile; run 'council profile default --clear'");
    expect(r.stderr).not.toContain("Skipped");
    mkdirSync(join(home, "profiles"), { recursive: true });
    expect((await council(["profile", "default"])).status).toBe(2);
  });
});
