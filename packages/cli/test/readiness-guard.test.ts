import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, MainHarness, REPO_ROOT } from "./helpers/main-harness.js";
import { realDeps } from "../src/run.js";

describe("readiness guard", () => {
  it("the real readiness check refuses the default endpoint under vitest", async () => {
    const saved = process.env.OLLAMA_HOST;
    delete process.env.OLLAMA_HOST;
    try {
      await expect(realDeps.readiness!(["local-qwen"], { signal: new AbortController().signal })).rejects.toThrow("without a stub endpoint");
    } finally { if (saved !== undefined) process.env.OLLAMA_HOST = saved; }
  });
});

describe("harness defaults send no HTTP", () => {
  let h: MainHarness;
  beforeEach(() => { h = createHarness(); });
  afterEach(() => h.cleanup());
  it("doctor --members local-qwen goes through the fail-closed doctor stub", async () => {
    const r = await h.run(["doctor", "--members", "local-qwen"]);
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).toContain("not available in the test harness");
  });
});

describe("docs/cli.md eval commands parse", () => {
  let h: MainHarness;
  beforeEach(() => { h = createHarness(); });
  afterEach(() => h.cleanup());
  const readme = readFileSync(join(REPO_ROOT, "docs/cli.md"), "utf8");
  const commands = readme.split("\n").filter((l) => /^\s*council eval --suite review /.test(l)).map((l) => l.slice(l.indexOf("--suite")));
  it("finds both owner handoff commands", () => { expect(commands).toHaveLength(2); });
  for (const [i, c] of commands.entries()) {
    it(`handoff command ${i + 1} is accepted with --dry-run`, async () => {
      const argv = ["eval", ...c.trim().split(/\s+/).map((t) => (t === "--yes" ? "--dry-run" : t))];
      const r = await h.run(argv);
      expect(r.code).not.toBe(2);
      expect(r.stdout + r.stderr).not.toMatch(/unknown flag|Usage:/);
    });
  }
});
