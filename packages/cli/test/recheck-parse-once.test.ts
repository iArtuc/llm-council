import { describe, it, expect, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as engine from "@council/engine";

vi.mock("@council/engine", async (orig) => {
  const real = await orig<typeof import("@council/engine")>();
  return { ...real, parseUnifiedDiff: vi.fn(real.parseUnifiedDiff) };
});
const { captureRecheck } = await import("../src/git-diff.js");

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("captureRecheck parsing", () => {
  it("parses each patch section once, however many paths are selected", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "council-rpo-")));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
    for (const p of paths) writeFileSync(join(dir, p), "one\n");
    git("add", "."); git("commit", "-qm", "base");
    for (const p of paths) writeFileSync(join(dir, p), "two\n");
    const parse = vi.mocked(engine.parseUnifiedDiff);
    parse.mockClear();
    const r = captureRecheck({ baseSha: git("rev-parse", "HEAD"), paths, renames: [] }, dir, dir);
    expect(Object.values(r.states)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(paths.length);
  });
});

describe("prepareRecheck parsing", () => {
  it("does not parse the capture again: the count does not grow with the findings", async () => {
    const { mkdtempSync: mk } = await import("node:fs");
    const home = mk(join(tmpdir(), "council-rpo-home-"));
    const prevHome = process.env.COUNCIL_HOME;
    process.env.COUNCIL_HOME = home;
    try {
      dir = realpathSync(mk(join(tmpdir(), "council-rpo-")));
      const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      const body = (x: string) => Array.from({ length: 12 }, (_, i) => `l${i}`).map((l, i) => (i % 2 ? `${l}${x}` : l)).join("\n") + "\n";
      writeFileSync(join(dir, "a.ts"), body(""));
      git("add", "."); git("commit", "-qm", "base");
      const baseSha = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "a.ts"), body("-r"));
      const patch = execFileSync("git", ["diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", baseSha], { cwd: dir, encoding: "utf8" });
      const items = Array.from({ length: 6 }, (_, i) => ({ path: "a.ts", line: 2 + 2 * i, side: "new" as const, severity: "minor" as const, title: `T${i}`, evidence: "e", impact: "i" }));
      const rec = engine.buildRunRecord(
        { runId: "20260101T000000-aaaaaa", question: "q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: null, verdict: "v", errors: [], findings: { items, dropped: [] } },
        { timestamp: "t", mode: "review", effort: "low", members: ["claude"], workspace: dir, artifact: patch,
          artifactSource: { kind: "git-diff", selector: "worktree", baseSha, headSha: baseSha, paths: [], omitted: { untracked: [], binary: [] }, patchRange: { start: 0, end: patch.length } } },
      );
      await engine.saveRun(rec);
      const { prepareRecheck } = await import("../src/recheck-op.js");
      const parse = vi.mocked(engine.parseUnifiedDiff);
      const count = async (spec: string) => {
        parse.mockClear();
        const p = await prepareRecheck({ workspace: dir, policy: null, parentId: rec.runId, spec, cwd: dir });
        if ("code" in p) throw new Error(p.message);
        return parse.mock.calls.length;
      };
      expect(await count("1,2")).toBe(await count("1,2,3,4,5,6"));
    } finally {
      if (prevHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
