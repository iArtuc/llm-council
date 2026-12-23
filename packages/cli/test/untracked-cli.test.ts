import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, coverageOf, loadRun, mockMember, RunRecord } from "@council/engine";
import { renderAddition } from "../src/git-diff.js";
import { CONTEXT_HEADING } from "../src/file-capture.js";
import type { RunDeps } from "../src/run.js";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

// In-process main(); PATH holds only a `git` symlink. Members are counting mocks, so a refused run is provably silent.
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

let repo: string, bin: string, h: MainHarness;
let asks: string[], findings: unknown[];
const git = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
const w = (p: string, c: string | Buffer) => writeFileSync(join(repo, p), c);
const indexSha = () => createHash("sha256").update(readFileSync(join(repo, ".git", "index"))).digest("hex");
const savedRuns = (): string[] => { try { return readdirSync(join(h.home, "runs")).filter((f) => f.endsWith(".json")).sort(); } catch { return []; } };
const load = async (file: string): Promise<RunRecord> => {
  const before = process.env.COUNCIL_HOME;
  process.env.COUNCIL_HOME = h.home;
  try { return (await loadRun(file.slice(0, -5)))!; } finally { if (before === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = before; }
};

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "unt-repo-")));
  bin = mkdtempSync(join(tmpdir(), "unt-bin-"));
  h = createHarness();
  symlinkSync(GIT, join(bin, "git"));
  git("init", "-q", "-b", "main");
  w("a.ts", "const x = 1;\n"); w("staged.ts", "s\n");
  git("add", "."); git("commit", "-qm", "base");
  mkdirSync(join(repo, "src")); w("src/new.ts", "const n = 1;\nconst m = 2;\n");
  asks = []; findings = [];
});
afterEach(() => { for (const d of [repo, bin]) rmSync(d, { recursive: true, force: true }); h.cleanup(); });

const blk = (s: unknown) => "```json\n" + JSON.stringify(s) + "\n```";
const make = (id: string): CouncilMember => mockMember({
  id,
  respond: (p) => {
    asks.push(p);
    if (p.includes("You are the chairman")) return `## Verdict\nfine\n\n## Points of contention\nnone\n\n## Dissent\nNone.\n\n${blk({ findings })}`;
    if (p.includes('"ranking"')) {
      const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
      return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
    }
    return `opening by ${id}`;
  },
});
const deps = (): Partial<RunDeps> => ({
  doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
  roster: (ids) => ids.map(make),
});
const cli = (args: string[]) => h.run(args, { cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" }, deps: deps() });
const M3 = ["--members", "claude,codex,gemini", "--rounds", "0"];
const INC = (...paths: string[]) => ["review", "--diff", "--include-untracked", ...paths.flatMap((p) => ["--path", p]), ...M3];
const finding = (path: string, line: number, side: "new" | "old", evidence: string) => ({ path, line, side, severity: "major", title: "t", evidence, impact: "i" });

describe("council review --diff --include-untracked", () => {
  it("See it run: saves a run whose coverage lists the new file once, with the index untouched", async () => {
    w("unrelated.ts", "u\n"); git("add", "unrelated.ts"); // an unrelated staged change
    const before = indexSha();
    findings = [finding("src/new.ts", 1, "new", "const n = 1;")];
    const r = await cli([...INC("src/new.ts"), "--format", "pr"]);
    expect(r.code).toBe(0);
    const coverage = r.stdout.split("\n").filter((l) => l.startsWith("**Files reviewed:**"));
    expect(coverage).toHaveLength(1);
    expect(coverage[0].match(/src\/new\.ts/g)).toHaveLength(1);
    expect(r.stdout).toContain("**Files reviewed:** src/new.ts (1 finding)");
    const saved = savedRuns();
    expect(saved).toHaveLength(1);
    const rec = await load(saved[0]);
    expect(rec.artifactSource).toMatchObject({ includeUntracked: true, untrackedAdded: ["src/new.ts"], omitted: { untracked: [] } });
    const cov = coverageOf(rec)!;
    expect(cov.status === "known" && cov.files.map((f) => f.path)).toEqual(["src/new.ts"]);
    expect(rec.transcript.findings!.items).toHaveLength(1);
    expect(readFileSync(join(h.home, "runs", saved[0].replace(".json", ".md")), "utf8").match(/\*\*Files reviewed:\*\* src\/new\.ts/g)).toHaveLength(1);
    expect(indexSha()).toBe(before);
    expect(git("diff", "--cached", "--name-only").trim()).toBe("unrelated.ts");
  });

  it("keeps a finding on a + line and drops an old-side citation", async () => {
    findings = [finding("src/new.ts", 2, "new", "const m = 2;"), finding("src/new.ts", 2, "old", "const m = 2;")];
    expect((await cli(INC("src/new.ts"))).code).toBe(0);
    const rec = await load(savedRuns()[0]);
    expect(rec.transcript.findings!.items.map((f) => [f.side, f.line])).toEqual([["new", 2]]);
    expect(rec.transcript.findings!.dropped).toHaveLength(1);
  });

  it("mixed tracked + untracked + context: exact saved slice, context after it", async () => {
    w("a.ts", "const x = 2;\n"); w("docs.md", "spec\n");
    expect((await cli([...INC("src/new.ts", "a.ts"), "--context-file", "docs.md"])).code).toBe(0);
    const rec = await load(savedRuns()[0]);
    const r = (rec.artifactSource as { patchRange: { start: number; end: number } }).patchRange;
    const gitPatch = git("-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--", "a.ts");
    expect(rec.artifact!.slice(r.start, r.end)).toBe(gitPatch + renderAddition("src/new.ts", "const n = 1;\nconst m = 2;\n"));
    expect(rec.artifact!.indexOf(CONTEXT_HEADING)).toBeGreaterThanOrEqual(r.end);
  });

  it("an empty file, a quoted name, a Unicode name, CRLF and a missing final newline save, each once in coverage", async () => {
    w("e.txt", ""); w('q"b.ts', "q\n"); w("café.ts", "c\n"); w("crlf.txt", "a\r\nb\r\n"); w("nonl.txt", "z");
    const names = ["src/new.ts", "e.txt", 'q"b.ts', "café.ts", "crlf.txt", "nonl.txt"];
    expect((await cli(INC(...names))).code).toBe(0);
    const cov = coverageOf(await load(savedRuns()[0]))!;
    expect(cov.status === "known" && cov.files.map((f) => f.path).sort()).toEqual([...names].sort());
  });

  it("a lone empty untracked file exits 2 with NO_TEXT_HUNKS", async () => {
    w("e.txt", "");
    const r = await cli(INC("e.txt"));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("NO_TEXT_HUNKS");
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual([]);
  });

  it("plain --preview of a lone empty untracked file exits 2 with NO_TEXT_HUNKS, with or without context", async () => {
    w("e.txt", "");
    for (const extra of [[], ["--context-file", "a.ts"]]) {
      const r = await cli([...INC("e.txt"), ...extra, "--preview"]);
      expect(r.code, extra.join()).toBe(2);
      expect(r.stderr, extra.join()).toContain("NO_TEXT_HUNKS");
    }
    expect(asks).toEqual([]);
  });

  it("refuses unsafe input with exit 2, no ask, no saved run, and the index byte-identical", async () => {
    w(".gitignore", "ignored.log\n"); git("add", ".gitignore"); git("commit", "-qm", "ig");
    w("ignored.log", "i\n"); w("nul.bin", Buffer.from([0x61, 0, 0x62])); w("big.txt", "x".repeat(72_001));
    symlinkSync(join(repo, "a.ts"), join(repo, "link.ts")); mkdirSync(join(repo, "adir")); w("adir/f.ts", "f\n");
    w("unrelated.ts", "u\n"); git("add", "unrelated.ts");
    const before = indexSha();
    for (const p of ["ignored.log", "nul.bin", "big.txt", "link.ts", "../x", "adir"]) {
      const r = await cli(INC(p));
      expect(r.code, p).toBe(2);
      expect(asks, p).toEqual([]);
      expect(savedRuns(), p).toEqual([]);
      expect(indexSha(), p).toBe(before);
    }
    expect(git("diff", "--cached", "--name-only").trim()).toBe("unrelated.ts");
  });

  it("without the opt-in the file stays omitted, and the error hints at the flag", async () => {
    const r = await cli(["review", "--diff", "--path", "src/new.ts", ...M3]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no changes to review .*\(add --include-untracked to review them\)\n?$/);
    w("a.ts", "const x = 2;\n");
    const ok = await cli(["review", "--diff", "--path", "a.ts", "--path", "src/new.ts", ...M3]);
    expect(ok.code).toBe(0);
    expect(ok.stderr).toContain("add --include-untracked to review it");
    const cov = coverageOf(await load(savedRuns()[0]))!;
    expect(cov.status === "known" && [cov.files.map((f) => f.path), cov.untracked]).toEqual([["a.ts"], ["src/new.ts"]]);
  });

  it("plain --preview lists the addition's size and makes no call", async () => {
    const r = await cli([...INC("src/new.ts"), "--preview"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("added src/new.ts 26 bytes");
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual([]);
  });

  it("plain --preview of an untracked addition makes no doctor, readiness or roster call", async () => {
    const c = { doctor: 0, readiness: 0, roster: 0 };
    const r = await h.run([...INC("src/new.ts"), "--preview"], {
      cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" },
      deps: {
        doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
        readiness: async () => { c.readiness++; return []; },
        roster: (ids) => { c.roster++; return ids.map(make); },
      },
    });
    expect(r.code).toBe(0);
    expect(c).toEqual({ doctor: 0, readiness: 0, roster: 0 });
  });
});
