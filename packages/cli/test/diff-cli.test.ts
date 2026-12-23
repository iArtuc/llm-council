import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

// In-process main(); PATH holds only a `git` symlink so no member CLI is reachable (or payable).
// The cases that need a real child (stdio pipes) are in diff-cli.subprocess.test.ts.
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

let repo: string, bin: string, home: string, h: MainHarness;
const git = (...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
const write = (f: string, c: string) => writeFileSync(join(repo, f), c);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "council-dc-repo-"));
  bin = mkdtempSync(join(tmpdir(), "council-dc-bin-"));
  h = createHarness();
  home = h.home;
  symlinkSync(GIT, join(bin, "git"));
  git("init", "-q", "-b", "main");
  write("a.txt", "a\n");
  git("add", ".");
  git("commit", "-qm", "i");
});
afterEach(() => { for (const d of [repo, bin]) rmSync(d, { recursive: true, force: true }); h.cleanup(); });

async function cli(args: string[], opts: { cwd?: string } = {}) {
  const r = await h.run(args, { cwd: opts.cwd ?? repo, path: bin, env: { HOME: home } });
  return r;
}
const M = ["--members", "claude,codex", "--no-save"];

describe("council review --diff", () => {
  it("--preview prints the preview with no member preflight", async () => {
    write("a.txt", "a\nb\n");
    const r = await cli(["review", "--diff", "--preview"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Git diff (worktree, ");
    expect(r.stdout).toContain("a.txt +1 -0");
    expect(r.stdout).toMatch(/size: \d+ \/ 24000/);
    expect(r.stderr).not.toContain("Council failed: no working member CLIs");
  });

  it("a non-ref token after --diff stays the question", async () => {
    write("a.txt", "a\nb\n");
    const r = await cli(["review", "--diff", "focus on errors", ...M]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Council failed: no working member CLIs");
  });

  it("--diff <ref> is the base; uncommitted edits are not included", async () => {
    git("checkout", "-qb", "feat");
    write("t.txt", "t\n"); git("add", "t.txt"); git("commit", "-qm", "c");
    write("a.txt", "a\nlocal\n");
    const r = await cli(["review", "--diff", "main", "--preview"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Git diff (base main, ");
    expect(r.stdout).toContain("t.txt +1 -0");
    expect(r.stdout).not.toContain("a.txt");
  });

  it("--base prints the uncommitted-changes note", async () => {
    git("checkout", "-qb", "feat");
    write("t.txt", "t\n"); git("add", "t.txt"); git("commit", "-qm", "c");
    write("a.txt", "a\nlocal\n");
    const r = await cli(["review", "--base", "main", ...M]);
    expect(r.stderr).toContain("note: uncommitted changes are not included; use --diff without a ref to review them\n");
  });


  it("an oversize diff exits 2 before preflight, listing files", async () => {
    write("big.txt", "x\n".repeat(15000)); git("add", "big.txt");
    const r = await cli(["review", "--diff", ...M]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/diff is \d+ chars/);
    expect(r.stderr).toContain("24000");
    expect(r.stderr).toContain("big.txt");
    expect(r.stderr).not.toContain("Council failed: no working member CLIs");
  });

  it("fails clearly on empty diff, non-repo, unknown ref and flag conflicts", async () => {
    let r = await cli(["review", "--diff", ...M]);
    expect([r.code, r.stderr]).toEqual([2, expect.stringContaining("no changes to review")]);
    const plain = mkdtempSync(join(tmpdir(), "council-dc-plain-"));
    try {
      r = await cli(["review", "--diff", ...M], { cwd: plain });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("not a git repository");
    } finally { rmSync(plain, { recursive: true, force: true }); }
    r = await cli(["review", "--base", "nope", ...M]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown ref 'nope'");
    r = await cli(["review", "--diff", "--file", "x.md", ...M]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--file cannot be combined with --diff");
    r = await cli(["review", "--staged", "--base", "main", ...M]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--staged and --base cannot be used together");
  });
});

describe("council review --file", () => {
  it("See it run: --preview lists each file and the size, saves nothing", async () => {
    write("a.ts", "export const a = 1;\n"); write("b spec.md", "# spec\n");
    const r = await cli(["review", "q", "--file", "a.ts", "--file", "b spec.md", "--preview"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/"a\.ts"  20 bytes, 20 chars/);
    expect(r.stdout).toMatch(/"b spec\.md"  7 bytes, 7 chars/);
    expect(r.stdout).toMatch(/size: \d+ \/ 24000 \(with headers\)/);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("--diff <ref> with --include-untracked", () => {
  const stopped = (r: { code: number; stderr: string }, msg: string) => {
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(msg);
    expect(r.stderr).not.toContain("Council failed: no working member CLIs"); // never reached preflight
  };
  it("refuses a base ref, ask and decide before preflight", async () => {
    write("n.txt", "n\n");
    stopped(await cli(["review", "--diff", "main", "--include-untracked", "--path", "n.txt", ...M]), "needs the worktree diff");
    stopped(await cli(["ask", "--diff", "--include-untracked", "--path", "n.txt", ...M]), "only applies to review and critique");
    stopped(await cli(["decide", "--diff", "--include-untracked", "--path", "n.txt", ...M]), "only applies to review and critique");
  });
  it("checks the mode after the default profile is merged", async () => {
    write("a.txt", "a\nb\n");
    expect((await cli(["profile", "save", "rv", "--mode", "review", "--members", "claude,codex"])).code).toBe(0);
    expect((await cli(["profile", "default", "rv"])).code).toBe(0);
    const r = await cli(["--diff", "--include-untracked", "--path", "a.txt", "--no-save"]);
    expect(r.stderr).toContain("Council failed: no working member CLIs");
  });
});

describe("hunkless patches", () => {
  const ZEROS = `sha256:${"0".repeat(64)}`;
  const LINE = "NO_TEXT_HUNKS: the diff has no reviewable text hunks";
  const fixtures: Array<[string, () => void]> = [
    ["binary-only", () => { writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3])); git("add", "bin.dat"); }],
    ["chmod-only", () => chmodSync(join(repo, "a.txt"), 0o755)],
    ["pure rename", () => { git("mv", "a.txt", "b.txt"); }],
  ];
  const surfaces: Array<[string, string[], (r: { code: number; stdout: string; stderr: string }) => void]> = [
    ["plain preview", ["review", "--diff", "--preview"], (r) => {
      expect(r.code).toBe(2); expect(r.stderr).toContain(LINE); expect(r.stdout).toContain("Git diff (");
    }],
    ["structured preview", ["review", "--diff", "--preview", "--json"], (r) => {
      expect(r.code).toBe(2);
      const j = JSON.parse(r.stdout);
      expect(j).toMatchObject({ status: "blocked", fingerprint: null });
      expect(j.blockers[0].code).toBe("NO_TEXT_HUNKS");
    }],
    ["ordinary run", ["review", "--diff", "--members", "claude,codex"], (r) => {
      expect(r.code).toBe(2); expect(r.stdout).toBe(""); expect(r.stderr).toContain(LINE);
    }],
    ["guarded run", ["review", "--diff", "--require-fingerprint", ZEROS], (r) => {
      expect(r.code).toBe(2); expect(r.stdout).toBe(""); expect(r.stderr).toContain(LINE); expect(r.stderr).not.toContain("fingerprint mismatch");
    }],
  ];
  for (const [fname, setup] of fixtures) {
    for (const [sname, argv, check] of surfaces) {
      it(`${fname} on ${sname}: refused with zero probes, rosters, asks and records`, async () => {
        setup();
        const c = { doctor: 0, roster: 0, ask: 0 };
        const r = await h.run(argv, {
          cwd: repo, path: bin, env: { HOME: home },
          deps: {
            doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
            roster: (ids) => { c.roster++; return ids.map((id) => ({ id, name: id, async *ask() { c.ask++; yield "x"; } })); },
          },
        });
        check(r);
        expect(c).toEqual({ doctor: 0, roster: 0, ask: 0 });
        expect(existsSync(join(h.home, "runs"))).toBe(false);
      });
    }
  }

  it("a mixed text and binary patch reaches preflight", async () => {
    writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3])); git("add", "bin.dat");
    write("a.txt", "a\nb\n");
    const r = await cli(["review", "--diff", ...M]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Council failed: no working member CLIs");
  });
});
