import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENTRIES, launch, runChild } from "./helpers/cli-child.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "council-entry-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("shipped entry", () => {
  it("log of a missing run with stdin held open exits 1 with its complete stderr", async () => {
    const r = await runChild({ entry: ENTRIES.shipped, args: ["log", "no-such-run"], env: { COUNCIL_HOME: home, HOME: home }, stdin: "open" });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("no such run: no-such-run\n");
    expect(r.stdout).toBe("");
  });
});

describe("real SIGINT", () => {
  it("a stop signal mid-run exits 130 and saves nothing", async () => {
    const h = launch({
      entry: ENTRIES.sigint, args: ["q", "--members", "claude,codex", "--rounds", "0"],
      env: { COUNCIL_HOME: home, HOME: home }, stdin: "end",
    });
    await h.waitFor("stderr", /READY/);
    h.child.kill("SIGINT");
    const r = await h.result;
    expect(r.code).toBe(130);
    expect(existsSync(join(home, "runs"))).toBe(false);
  });
});
