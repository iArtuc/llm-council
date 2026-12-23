import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

// Runs `council eval` through main() in-process. The harness leaves PATH pointing nowhere so a regression
// can never reach a real member CLI (and spend subscription) from the test suite.
let h: MainHarness;
beforeEach(() => { h = createHarness(); });
afterEach(() => h.cleanup());

describe("council eval", () => {
  it("--dry-run runs the bundled question set and saves results under COUNCIL_HOME/evals", async () => {
    const r = await h.run(["eval", "--dry-run", "--members", "claude,codex,gemini", "--rounds", "0"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("# Council eval");
    expect(r.stdout).toContain("council vs best single");
    const [dir] = readdirSync(join(h.home, "evals"));
    const saved = JSON.parse(readFileSync(join(h.home, "evals", dir, "results.json"), "utf8"));
    expect(saved.dryRun).toBe(true);
    expect(saved.questions.length).toBeGreaterThan(0);
  });

  it("refuses a real run without --yes and spends nothing", async () => {
    const r = await h.run(["eval", "--members", "claude,codex"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--yes/);
    expect(r.stderr).toMatch(/~\d+ calls \(up to \d+ if every ranking needs its one retry\)/);
  });
});
