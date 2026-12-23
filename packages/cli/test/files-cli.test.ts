import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockMember } from "@council/engine";
import { main } from "../src/main.js";
import type { RunDeps } from "../src/run.js";
import { stubStdin } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => mkdtempSync(join(tmpdir(), p));
let home: string, polHome: string, bin: string, repo: string;
let savedPath: string | undefined, savedHome: string | undefined, restoreStdin: () => void;

beforeEach(() => {
  home = mk("council-fc-home-"); polHome = mk("council-fc-pol-"); bin = mk("council-fc-bin-"); repo = realpathSync(mk("council-fc-repo-"));
  symlinkSync(GIT, join(bin, "git"));
  execFileSync(GIT, ["init", "-q"], { cwd: repo });
  for (const d of ["src", "test", "docs"]) mkdirSync(join(repo, d));
  restoreStdin = stubStdin();
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  for (const d of [home, polHome, bin, repo]) rmSync(d, { recursive: true, force: true });
});

function harness(cwd = repo) {
  const out: string[] = [], err: string[] = [], prompts: string[] = [];
  const calls = { doctor: 0, roster: 0 };
  const deps: RunDeps = {
    roster: (ids) => {
      calls.roster++;
      return ids.map((id) => mockMember({ id, respond: (p) => { prompts.push(p); return p.includes("council chairman") ? `VERDICT by ${id}` : `answer from ${id}`; } }));
    },
    doctor: async (ids) => { calls.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
    cwd, out: (s) => out.push(s), err: (s) => err.push(s), policyHome: polHome,
  };
  return { deps, out, err, prompts, calls };
}
const w = (p: string, c: string | Buffer) => writeFileSync(join(repo, p), c);
const runs = () => { const d = join(home, "runs"); return existsSync(d) ? readdirSync(d) : []; };
const lastRecord = () => JSON.parse(readFileSync(join(home, "runs", runs().filter((f) => f.endsWith(".json")).sort().pop()!), "utf8"));
const M = ["--members", "claude,codex", "--rounds", "0"];

describe("--file runs", () => {
  it("captures several files from a subdirectory, records the snapshot and manifest", async () => {
    w("src/impl.ts", "é😀\r\nx"); w("test/impl.test.ts", "t\n"); w("docs/b spec.md", "");
    const h = harness(join(repo, "src"));
    expect(await main(["review", "q", "--file", "impl.ts", "--file", "../test/impl.test.ts", "--file", "../docs/b spec.md", ...M], h.deps)).toBe(0);
    const rec = lastRecord();
    const framed = '=== FILE "src/impl.ts" (9 bytes, 6 chars) ===\né😀\r\nx\n=== FILE "test/impl.test.ts" (2 bytes, 2 chars) ===\nt\n\n=== FILE "docs/b spec.md" (0 bytes, 0 chars) ===\n\n';
    expect(rec.artifact).toBe(framed);
    expect(rec.artifactSource).toEqual({ kind: "files", files: [
      { path: "src/impl.ts", bytes: 9, chars: 6 }, { path: "test/impl.test.ts", bytes: 2, chars: 2 }, { path: "docs/b spec.md", bytes: 0, chars: 0 },
    ] });
    const md = readFileSync(join(home, "runs", runs().find((f) => f.endsWith(".md"))!), "utf8");
    expect(md).toContain('- file: "src/impl.ts" (9 bytes, 6 chars)');
    expect(md).toContain('- file: "docs/b spec.md" (0 bytes, 0 chars)');
    const err = h.err.join("\n");
    expect(err).toContain('"src/impl.ts"  9 bytes, 6 chars');
    expect(err).toContain(`size: ${framed.length} / 24000 (with headers)`);
    // findings are for git-diff sources only
    expect(h.prompts.some((p) => p.includes('{"findings"'))).toBe(false);
    expect(rec.transcript.findings).toBeUndefined();
  });

  it("works for a single file outside any git repo", async () => {
    const dir = realpathSync(mk("council-fc-nogit-"));
    try {
      writeFileSync(join(dir, "n.txt"), "hello");
      const h = harness(dir);
      expect(await main(["critique", "q", "--file", "n.txt", ...M], h.deps)).toBe(0);
      expect(lastRecord().artifactSource).toEqual({ kind: "files", files: [{ path: "n.txt", bytes: 5, chars: 5 }] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps stdout clean for --format pr and --json", async () => {
    w("a.ts", "x");
    let h = harness();
    expect(await main(["review", "q", "--file", "a.ts", "--format", "pr", ...M], h.deps)).toBe(0);
    expect(h.out.join("\n")).toContain("## Council review");
    expect(h.out.join("\n")).not.toContain("bytes,");
    expect(h.err.join("\n")).toContain('"a.ts"  1 bytes, 1 chars');
    h = harness();
    await main(["review", "q", "--file", "a.ts", "--json", ...M], h.deps);
    expect(() => JSON.parse(h.out.join("\n"))).not.toThrow();
  });

  it("previews without a probe, roster, run or save", async () => {
    w("a.ts", "aa"); w("b spec.md", "b");
    const h = harness();
    expect(await main(["review", "q", "--file", "a.ts", "--file", "b spec.md", "--preview"], h.deps)).toBe(0);
    const out = h.out.join("\n");
    expect(out).toContain('"a.ts"  2 bytes, 2 chars');
    expect(out).toMatch(/size: \d+ \/ 24000 \(with headers\)/);
    expect([h.calls.doctor, h.calls.roster, runs().length]).toEqual([0, 0, 0]);
    w("nul.bin", Buffer.from([0, 1]));
    const h2 = harness();
    expect(await main(["review", "q", "--file", "a.ts", "--file", "nul.bin", "--preview"], h2.deps)).toBe(2);
    expect([h2.calls.doctor, h2.calls.roster, runs().length]).toEqual([0, 0, 0]);
  });

  it("allows exactly 24000 framed chars and refuses 24001", async () => {
    w("a.txt", "x".repeat(23951));
    let h = harness();
    expect(await main(["review", "q", "--file", "a.txt", ...M], h.deps)).toBe(0);
    expect(h.calls.doctor).toBe(1);
    w("a.txt", "x".repeat(23952));
    h = harness();
    expect(await main(["review", "q", "--file", "a.txt", ...M], h.deps)).toBe(2);
    expect(h.err.join("\n")).toContain("file artifact is 24001 chars including headers (limit 24000). Remove a --file and retry.");
    expect(h.calls.doctor).toBe(0);
  });

  it("refuses every rejection class before any probe, roster or save", async () => {
    mkdirSync(join(repo, "nested")); execFileSync(GIT, ["init", "-q"], { cwd: join(repo, "nested") }); w("nested/n.ts", "n");
    w("real.ts", "r"); symlinkSync(join(repo, "real.ts"), join(repo, "link.ts"));
    symlinkSync(join(repo, "src"), join(repo, "linkdir")); w("src/s.ts", "s");
    w("nul.bin", Buffer.from([0x61, 0])); w("bad.txt", Buffer.from([0xc3, 0x28])); w("big.txt", Buffer.alloc(72001, 0x78));
    execFileSync("/usr/bin/mkfifo", [join(repo, "fifo")]); linkSync(join(repo, "real.ts"), join(repo, "hard.ts"));
    const cases: string[][] = [["../outside.ts"], ["nested/n.ts"], ["link.ts"], ["linkdir/s.ts"], ["nul.bin"], ["bad.txt"], ["fifo"], ["real.ts", "hard.ts"], ["big.txt"]];
    for (const files of cases) {
      const h = harness(join(repo, "src"));
      const argv = ["review", "q", ...files.flatMap((f) => ["--file", f.startsWith("../outside") ? f : join(repo, f)]), ...M];
      const code = await main(argv.map((a) => (a === join(repo, "../outside.ts") ? "../../outside.ts" : a)), h.deps);
      expect(code, files.join()).toBe(2);
      expect(h.err.join("\n"), files.join()).toContain("--file");
      expect([h.calls.doctor, h.calls.roster, runs().length], files.join()).toEqual([0, 0, 0]);
    }
  });

  it("refuses when the workspace cannot be resolved", async () => {
    w("a.ts", "x");
    const empty = mk("council-fc-empty-");
    try {
      process.env.PATH = empty;
      const h = harness();
      expect(await main(["review", "q", "--file", "a.ts", ...M], h.deps)).toBe(2);
      expect(h.err.join("\n")).toContain("--file: cannot resolve workspace (");
    } finally { rmSync(empty, { recursive: true, force: true }); }
  });

  it("follows the saved snapshot after the files change, and discloses a clipped one", async () => {
    w("src/a.ts", "ORIGINAL TEXT"); w("src/b.ts", "other");
    expect(await main(["review", "q", "--file", "src/a.ts", "--file", "src/b.ts", ...M], harness().deps)).toBe(0);
    w("src/a.ts", "NEW TEXT"); unlinkSync(join(repo, "src/b.ts"));
    const h = harness();
    expect(await main(["follow", "why?"], h.deps)).toBe(0);
    const rec = lastRecord();
    expect(rec.artifact).toContain("ORIGINAL TEXT");
    expect(rec.artifact).not.toContain("NEW TEXT");
  });

  it("follow prints a note when the files snapshot is clipped", async () => {
    w("a.txt", "x".repeat(23900));
    expect(await main(["review", "q", "--file", "a.txt", ...M], harness().deps)).toBe(0);
    const h = harness();
    expect(await main(["follow", "why?"], h.deps)).toBe(0);
    expect(h.err.join("\n")).toMatch(/note: the saved file snapshot of \S+ is clipped to fit \(\d+ of 239\d\d chars\)/);
  });
});
