import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dryRunMember, MemberError, type CouncilMember } from "@council/engine";
import type { RunDeps } from "../src/run.js";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

// In-process main() with PATH pointing nowhere, so nothing can reach a member CLI.
let h: MainHarness;
let home: string;
const run = async (args: string[], deps?: Partial<RunDeps>) => { const r = await h.run(args, { deps }); return { ...r, status: r.code }; };

// Stub members for `eval --suite review --dry-run`, injected as deps.reviewEvalMember.
const stubMembers = (stub: "exit" | "findings-only" | "sigint"): Partial<RunDeps> => {
  let stopped = false;
  return {
    reviewEvalMember: (id: string): CouncilMember => {
      const dry = dryRunMember(id);
      if (stub === "exit") return { ...dry, async *ask() { throw new MemberError(id, "exit", "provider down"); } };
      if (stub === "findings-only") return { ...dry, async *ask() { yield '```json\n{"findings": []}\n```'; } };
      return {
        ...dry,
        async *ask(_p, signal) {
          // In-process stand-in for a real signal (the real one is covered by entry.subprocess.test.ts).
          if (!stopped) { stopped = true; process.emit("SIGINT", "SIGINT"); }
          await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
          throw new MemberError(id, "cancelled", "aborted");
        },
      };
    },
  };
};
const runStub = (stub: "exit" | "findings-only" | "sigint", args: string[]) => run(args, stubMembers(stub));
beforeEach(() => { h = createHarness(); home = h.home; });
afterEach(() => h.cleanup());
const empty = () => readdirSync(home).length === 0;

describe("council eval --suite review", () => {
  it("--dry-run prints the estimate first, a report, and saves both files", async () => {
    const r = await run(["eval", "--suite", "review", "--dry-run"]);
    expect(r.status, r.stderr).toBe(0);
    const first = r.stderr.split("\n")[0];
    expect(first).toContain("180");
    expect(first).toContain("264");
    for (const arm of ["quick", "full", "solo"]) expect(r.stdout.match(new RegExp(`^\\| ${arm} \\|`, "gm"))).toHaveLength(1);
    expect(r.stdout.match(/^\| r\d\d \|/gm)).toHaveLength(12);
    const [dir] = readdirSync(join(home, "evals"));
    const saved = JSON.parse(readFileSync(join(home, "evals", dir, "results.json"), "utf8"));
    expect(saved).toMatchObject({ suite: "review", dryRun: true });
    expect(saved.fixtures).toHaveLength(12);
    expect(existsSync(join(home, "evals", dir, "report.md"))).toBe(true);
  });

  it("--no-save writes nothing", async () => {
    const r = await run(["eval", "--suite", "review", "--dry-run", "--no-save"]);
    expect(r.status, r.stderr).toBe(0);
    expect(empty()).toBe(true);
  });

  it("refuses without --yes, after the estimate, and spends nothing", async () => {
    const r = await run(["eval", "--suite", "review"]);
    expect(r.status).toBe(2);
    expect(r.stderr.split("\n")[0]).toContain("180");
    expect(r.stderr).toMatch(/--yes/);
    expect(empty()).toBe(true);
  });

  it("--yes fails preflight when a CLI is missing, saving nothing", async () => {
    const r = await run(["eval", "--suite", "review", "--yes"]);
    expect(r.status).toBe(2);
    expect(r.stderr.split("\n")[0]).toContain("180");
    expect(r.stderr).toContain("preflight failed");
    expect(empty()).toBe(true);
  });

  const MIXED = ["eval", "--suite", "review", "--fixture", "r05,r09", "--arms", "quick,solo", "--members", "codex,gemini,local-qwen", "--chair", "codex", "--solo", "codex"];
  const LOCAL_SOLO = ["eval", "--suite", "review", "--fixture", "r05", "--arms", "solo", "--members", "local-qwen", "--solo", "local-qwen"];

  it("runs a selected mixed plan as a dry run", async () => {
    const r = await run([...MIXED, "--dry-run", "--no-save"]);
    expect(r.status, r.stderr).toBe(0);
    const first = r.stderr.split("\n")[0];
    for (const t of ["r05,r09", "quick,solo", "chair codex", "solo codex", "~10 model calls (up to 10)"]) expect(first).toContain(t);
    expect(r.stdout.match(/^\| quick \|/gm)).toHaveLength(1);
    expect(r.stdout.match(/^\| solo \|/gm)).toHaveLength(1);
    expect(r.stdout).not.toMatch(/^\| full \|/m);
    expect(r.stdout.match(/^\| r\d\d \|/gm)).toHaveLength(2);
    expect(empty()).toBe(true);
  });

  it("estimates a local solo-only run at one call", async () => {
    const r = await run([...LOCAL_SOLO, "--dry-run", "--no-save"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr.split("\n")[0]).toContain("~1 model calls (up to 1)");
  });

  it("refuses the selected plan without --yes and fails preflight with it", async () => {
    const r = await run(MIXED);
    expect(r.status).toBe(2);
    expect(r.stderr.split("\n")[0]).toContain("(up to 10)");
    expect(r.stderr).toMatch(/--yes/);
    const y = await run([...MIXED, "--yes"]);
    expect(y.status).toBe(2);
    expect(y.stderr).toContain("preflight failed");
    const l = await run([...LOCAL_SOLO, "--yes"]);
    expect(l.status).toBe(2);
    expect(l.stderr).toContain("preflight failed: local-qwen");
    expect(empty()).toBe(true);
  });

  it("rejects bad selections with exit 2 and saves nothing", async () => {
    const R = ["eval", "--suite", "review", "--dry-run"];
    for (const extra of [
      ["--fixture", "r99"], ["--members", "claude,codex"], ["--arms", "quick", "--members", "claude"],
      ["--chair", "gemini", "--members", "claude,codex,local-qwen"], ["--solo", "nobody"], ["--arms", "solo", "--chair", "codex"],
    ]) {
      const r = await run([...R, ...extra]);
      expect(r.status, extra.join(" ")).toBe(2);
    }
    expect(empty()).toBe(true);
  });

  it("does not need claude: the chair defaults to the first member", async () => {
    const r = await run(["eval", "--suite", "review", "--members", "codex,gemini,local-qwen", "--dry-run", "--no-save"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr.split("\n")[0]).toContain("chair codex");
  });

  it("saves the plan and a phraseMisses array", async () => {
    const r = await run(["eval", "--suite", "review", "--fixture", "r01", "--arms", "solo", "--dry-run"]);
    expect(r.status, r.stderr).toBe(0);
    const [dir] = readdirSync(join(home, "evals"));
    const saved = JSON.parse(readFileSync(join(home, "evals", dir, "results.json"), "utf8"));
    expect(saved).toMatchObject({ suite: "review", suiteVersion: 1, plan: { fixtures: ["r01"], arms: ["solo"] } });
    expect(saved.fixtures).toHaveLength(1);
    expect(Object.keys(saved.fixtures[0].arms)).toEqual(["solo"]);
    expect(Array.isArray(saved.phraseMisses)).toBe(true);
  });

  describe("budgets, wall caps and --strict", () => {
    const SEE = [...LOCAL_SOLO, "--dry-run"];
    const savedResults = () => {
      const [dir] = readdirSync(join(home, "evals"));
      return JSON.parse(readFileSync(join(home, "evals", dir, "results.json"), "utf8"));
    };

    it("prints only the solo budgets for a solo-only plan", async () => {
      const r = await run([...SEE, "--no-save"]);
      expect(r.status, r.stderr).toBe(0);
      const first = r.stderr.split("\n")[0];
      for (const t of ["Solo 300s wall", "300s first-output grace", "90s stream idle", "1200s ceiling"]) expect(first).toContain(t);
      for (const t of ["quick", "Full", "answer cutoff", "chair reserve"]) expect(first).not.toContain(t);
    });

    it("prints the exact default budget sentence for all arms", async () => {
      const first = (await run(["eval", "--suite", "review", "--dry-run", "--no-save"])).stderr.split("\n")[0];
      expect(first).toContain("Budgets per fixture — quick 120s wall, 90s answer cutoff, 30s chair reserve. Full 600s wall. Solo 300s wall. Per call after dispatch — 300s first-output grace, 90s stream idle, 1200s ceiling. The earliest applicable timer wins.");
      expect(first).toContain("180");
      expect(first).toContain("264");
    });

    it("prints quick and solo budgets for a mixed plan with a solo cap", async () => {
      const first = (await run([...MIXED, "--solo-wall-cap", "60", "--dry-run", "--no-save"])).stderr.split("\n")[0];
      expect(first).toContain("quick 120s wall, 90s answer cutoff, 30s chair reserve.");
      expect(first).toContain("Solo 60s wall.");
      expect(first).not.toContain("Full");
    });

    it("rejects caps for unselected arms or out of range, saving nothing", async () => {
      for (const x of [["--arms", "solo", "--full-wall-cap", "60"], ["--arms", "quick", "--solo-wall-cap", "60", "--members", "claude,codex"], ["--solo-wall-cap", "5"]]) {
        expect((await run(["eval", "--suite", "review", "--dry-run", ...x])).status, x.join(" ")).toBe(2);
      }
      expect(empty()).toBe(true);
    });

    it("--strict on a failed arm reports, saves, and exits 1", async () => {
      const r = await runStub("exit", [...SEE, "--strict"]);
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toMatch(/\| r05 \| solo \| local-qwen \| answer \| exit \| n\/a \| .*provider error/);
      expect(r.stderr).toContain("strict: 1 broken arm(s)");
      const saved = savedResults();
      expect(saved.budgets.solo.wallSec).toBe(300);
      expect(saved.budgets.quick).toBeUndefined();
      expect(saved.fixtures[0].arms.solo.failures[0]).toMatchObject({ memberId: "local-qwen", stage: "answer", kind: "exit", message: "provider error" });
      expect(saved.settings.soloWallCapSec).toBe(300);
    });

    it("without --strict the same failure exits 0, still reporting and saving", async () => {
      const r = await runStub("exit", SEE);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("provider error");
      expect(r.stdout).not.toContain("provider down");
      expect(savedResults().fixtures[0].arms.solo.outcome).toBe("failed");
    });

    it("--strict with --no-save exits 1 and saves nothing", async () => {
      expect((await runStub("exit", [...SEE, "--strict", "--no-save"])).status).toBe(1);
      expect(empty()).toBe(true);
    });

    it("a findings-only reply is a strict failure", async () => {
      expect((await runStub("findings-only", [...SEE, "--strict", "--no-save"])).status).toBe(1);
      expect((await runStub("findings-only", [...SEE, "--no-save"])).status).toBe(0);
    });

    it("a clean dry run passes --strict", async () => {
      expect((await run([...SEE, "--strict", "--no-save"])).status).toBe(0);
    });

    it("a stop signal keeps its code under --strict", async () => {
      expect((await runStub("sigint", [...SEE, "--strict", "--no-save"])).status).toBe(130);
    });
  });
});
