import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { patchFiles, parseUnifiedDiff } from "@council/engine";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { isInsideGitWorktreeAsync, strictWorkspaceOfAsync, workspaceOf, strictWorkspaceOf, isInsideGitWorktree, WorkspaceError, captureDiff, isCommitRef, resolveDiffCandidate, hasUncommittedChanges, captureRecheck, formatPreview, formatOversize, GitDiffError, validateIncludedPaths, captureDiffAsync, renderAddition, captureRecheckAsync, isCommitRefAsync, resolveDiffCandidateAsync, hasUncommittedChangesAsync } from "../src/git-diff.js";

let dir: string;
const git = (...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" }).trim();
const write = (f: string, c: string | Buffer) => writeFileSync(join(dir, f), c);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "council-gd-"));
  git("init", "-q", "-b", "main");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function commitBase(files: Record<string, string | Buffer>) {
  for (const [f, c] of Object.entries(files)) write(f, c);
  git("add", ".");
  git("commit", "-qm", "init");
}
const wt = (paths: string[] = []) => captureDiff({ selector: "worktree", paths }, dir);

describe("captureDiff", () => {
  it("worktree has staged + unstaged; staged only the index", () => {
    commitBase({ "a.txt": "a\n", "b.txt": "b\n" });
    write("a.txt", "a\nmore\n"); git("add", "a.txt");
    write("b.txt", "b\nmore\n");
    expect(wt().files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
    expect(captureDiff({ selector: "staged", paths: [] }, dir).files.map((f) => f.path)).toEqual(["a.txt"]);
  });

  it("base mode diffs merge-base..HEAD and records shas", () => {
    commitBase({ "t.txt": "t\n", "u.txt": "u\n" });
    git("checkout", "-qb", "feat");
    write("t.txt", "t\nx\n"); git("commit", "-qam", "c");
    write("u.txt", "u\nlocal\n");
    const c = captureDiff({ selector: "base", base: "main", paths: [] }, dir);
    expect(c.files.map((f) => f.path)).toEqual(["t.txt"]);
    expect(c.source.baseSha).toBe(git("merge-base", "main", "HEAD"));
    expect(c.source.headSha).toBe(git("rev-parse", "HEAD"));
    expect(c.artifact.startsWith("Git diff (base main, ")).toBe(true);
    expect(hasUncommittedChanges(dir, [])).toBe(true);
  });

  it("isCommitRef and hasUncommittedChanges", () => {
    commitBase({ "a.txt": "a\n" });
    expect(isCommitRef("main", dir)).toBe(true);
    expect(isCommitRef("focus on errors", dir)).toBe(false);
    expect(isCommitRef("nope", dir)).toBe(false);
    expect(isCommitRef("main", tmpdir())).toBe(false);
    expect(hasUncommittedChanges(dir, [])).toBe(false);
    write("a.txt", "x\n");
    expect(hasUncommittedChanges(dir, [])).toBe(true);
  });

  it("scopes by path, matching literally", () => {
    commitBase({ "a.txt": "a\n", "b.txt": "b\n", "x*.txt": "1\n", "xy.txt": "2\n" });
    for (const f of ["a.txt", "b.txt", "x*.txt", "xy.txt"]) write(f, "changed\n");
    const c = wt(["a.txt"]);
    expect(c.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(c.artifact).not.toContain("b.txt");
    expect(c.artifact.split("\n")[1]).toBe("Paths: a.txt");
    expect(wt(["x*.txt"]).files.map((f) => f.path)).toEqual(["x*.txt"]);
  });

  it("collapses untracked folders and caps listed names", () => {
    commitBase({ "a.txt": "a\n" });
    write("a.txt", "a\nb\n");
    mkdirSync(join(dir, "build"));
    for (let i = 0; i < 40; i++) write(`build/f${i}.js`, "x\n");
    for (let i = 0; i < 30; i++) write(`u${i}.txt`, "x\n");
    const c = wt();
    expect(c.source.omitted.untracked).toContain("build/");
    expect(c.source.omitted.untracked).not.toContain("build/f0.js");
    expect(c.artifact).toContain("and 11 more");
    expect(c.artifact).not.toContain("u29.txt");
    expect(formatPreview(c, 24000)).toContain("and 11 more");
  });

  it("puts a non-ref --diff token back into the question at its index", () => {
    commitBase({ "a.txt": "a\n" });
    expect(resolveDiffCandidate({ token: "focus", index: 1 }, ["why"], undefined, dir))
      .toEqual({ selector: undefined, base: undefined, parts: ["why", "focus"] });
    expect(resolveDiffCandidate({ token: "focus", index: 0 }, ["on", "errors"], undefined, dir).parts)
      .toEqual(["focus", "on", "errors"]);
    expect(resolveDiffCandidate({ token: "HEAD", index: 0 }, ["why"], undefined, dir))
      .toEqual({ selector: "base", base: "HEAD", parts: ["why"] });
    expect(() => resolveDiffCandidate({ token: "HEAD", index: 0 }, [], "staged", dir)).toThrow(GitDiffError);
    // `--base main --diff focus`: the explicit base survives and the token stays a question word.
    expect(resolveDiffCandidate({ token: "focus", index: 0 }, ["on"], "base", dir, "main"))
      .toEqual({ selector: "base", base: "main", parts: ["focus", "on"] });
  });

  it("lists untracked and binary files as omitted", () => {
    commitBase({ "a.txt": "a\n", "b.bin": Buffer.from([0, 1, 2]) });
    write("a.txt", "a\nb\n");
    write("b.bin", Buffer.from([0, 9, 9, 9]));
    write("new.txt", "n\n");
    const c = wt();
    expect(c.source.omitted).toEqual({ untracked: ["new.txt"], binary: ["b.bin"] });
    expect(c.artifact).toContain("Omitted: untracked new.txt; binary b.bin");
    expect(c.artifact).toContain("Binary files a/b.bin and b/b.bin differ");
    expect(c.artifact).not.toContain("+n");
  });

  it("counts files and lines in the header", () => {
    commitBase({ "a.txt": "1\n2\n", "b.txt": "x\n" });
    write("a.txt", "1\n2\n3\n4\n"); write("b.txt", "y\n");
    // a: +2 ; b: +1 -1
    expect(wt().artifact.split("\n")[0]).toMatch(/, 2 files, \+3\/-1\)$/);
  });

  it("fails clearly", () => {
    commitBase({ "a.txt": "a\n" });
    expect(() => wt()).toThrow("no changes to review");
    expect(() => captureDiff({ selector: "base", base: "nope", paths: [] }, dir)).toThrow(/unknown ref 'nope': .+/);
    const other = mkdtempSync(join(tmpdir(), "council-gd-"));
    try { expect(() => captureDiff({ selector: "worktree", paths: [] }, other)).toThrow(/not a git repository/); }
    finally { rmSync(other, { recursive: true, force: true }); }
    expect(() => wt()).toThrow(GitDiffError);
  });

  it("keeps a pure rename small and names both paths", () => {
    const big = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n") + "\n";
    commitBase({ "old.txt": big });
    git("mv", "old.txt", "new.txt");
    const c = wt();
    expect(c.files).toEqual([expect.objectContaining({ path: "new.txt", from: "old.txt", adds: 0, dels: 0 })]);
    expect(c.chars).toBeLessThan(1000);
    expect(formatPreview(c, 24000)).toContain("old.txt => new.txt +0 -0");
  });

  it("attributes a type change's two chunks to one file", () => {
    commitBase({ "a.txt": "x\n".repeat(50), "z.txt": "z\n" });
    rmSync(join(dir, "a.txt")); symlinkSync("z.txt", join(dir, "a.txt"));
    write("z.txt", "z\n".repeat(400));
    const c = wt();
    const a = c.files.find((f) => f.path === "a.txt")!, z = c.files.find((f) => f.path === "z.txt")!;
    expect(a.patchChars).toBeGreaterThan(100); // deletion + symlink chunks
    expect(z.patchChars).toBeGreaterThan(400 * 2);
    expect(a.patchChars + z.patchChars).toBe(c.artifact.length - c.artifact.indexOf("diff --git "));
  });

  it("names untracked files when the tracked diff is empty", () => {
    commitBase({ "a.txt": "a\n" });
    write("new.txt", "n\n");
    expect(() => wt()).toThrow("no changes to review (untracked files are not included: new.txt)");
  });

  it("base mode records the merge-base sha the patch was taken from", () => {
    commitBase({ "t.txt": "t\n" });
    git("checkout", "-qb", "feat");
    write("t.txt", "t\nx\n"); git("commit", "-qam", "c");
    git("checkout", "-q", "main"); write("m.txt", "m\n"); git("add", "m.txt"); git("commit", "-qm", "m");
    git("checkout", "-q", "feat");
    const c = captureDiff({ selector: "base", base: "main", paths: [] }, dir);
    expect(c.files.map((f) => f.path)).toEqual(["t.txt"]);
    expect(c.source.baseSha).toBe(git("merge-base", "main", "feat"));
  });

  it("pins a/ b/ prefixes and unquoted names whatever the git config", () => {
    commitBase({ "café.txt": "a\n" });
    git("config", "diff.noprefix", "true");
    write("café.txt", "a\nb\n");
    const c = wt();
    expect(c.artifact).toContain("diff --git a/café.txt b/café.txt");
    expect(c.files[0].patchChars).toBeGreaterThan(0);
  });

  it("reports a repo with no commits", () => {
    expect(() => wt()).toThrow("no commits yet");
  });

  const REAL_DIFF = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "-M", "--src-prefix=a/", "--dst-prefix=b/", "HEAD"];
  const sliceOf = (c: ReturnType<typeof wt>) => c.artifact.slice(c.source.patchRange!.start, c.source.patchRange!.end);

  it("records the patch's exact range, whatever the names", () => {
    commitBase({ "café ü.ts": "a\n" });
    write("café ü.ts", "a\nb\n");
    write("u\ndiff --git ax bx\n", "n\n");
    const c = wt();
    expect(c.source.omitted.untracked).toEqual(["u\ndiff --git ax bx\n"]);
    expect(sliceOf(c)).toBe(git(...REAL_DIFF) + "\n");
    expect(c.source.patchRange!.start).toBe(c.patchStart);
  });

  it.skipIf(process.platform === "win32")("describes the printed patch only, when the worktree changes after it and numstat is unavailable", () => {
    commitBase({ "a.ts": "a\n", "late.ts": "l\n", "late.bin": "text\n" });
    write("a.ts", "a\nb\n");
    const fake = mkdtempSync(join(tmpdir(), "council-gd-fakegit-"));
    const out = join(fake, "patch.out");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(fake, "git"), [
      "#!/bin/sh", `case " $* " in`, `*" --numstat "*) exit 1;;`,
      `*" diff "*) "${real}" "$@" > "${out}"; rc=$?; printf 'more\\n' >> "${join(dir, "late.ts")}"; printf 'x\\0y' > "${join(dir, "late.bin")}"; cat "${out}"; exit $rc;;`,
      "esac", `exec "${real}" "$@"`, "",
    ].join("\n"));
    chmodSync(join(fake, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${fake}:${saved}`;
    try {
      const c = wt();
      expect(c.files.map((f) => f.path)).toEqual(["a.ts"]);
      expect(c.source.omitted.binary).toEqual([]);
      expect(sliceOf(c)).toBe(readFileSync(out, "utf8"));
    } finally { process.env.PATH = saved; rmSync(fake, { recursive: true, force: true }); }
  });

  it("decodes a quoted binary name and keeps a binary-to-symlink path in both lists", () => {
    commitBase({ 'bin "q".dat': Buffer.from([0, 1]), "t.bin": Buffer.from([0, 2]), "z.txt": "z\n" });
    write('bin "q".dat', Buffer.from([0, 9, 9]));
    rmSync(join(dir, "t.bin")); symlinkSync("z.txt", join(dir, "t.bin"));
    const c = wt();
    expect(c.source.omitted.binary).toEqual(['bin "q".dat', "t.bin"]);
    expect(c.files.find((f) => f.path === "t.bin")!.binary).toBe(false);
    expect(c.files.find((f) => f.path === 'bin "q".dat')!.binary).toBe(true);
  });

  it("scopes untracked names to --path", () => {
    commitBase({ "a.txt": "a\n" });
    write("a.txt", "a\nb\n"); write("x.txt", "x\n");
    expect(wt(["a.txt"]).source.omitted.untracked).toEqual([]);
  });
});

describe("formatters", () => {
  it("formatPreview shows header, files and size", () => {
    commitBase({ "a.txt": "a\n" });
    write("a.txt", "a\nb\n");
    const out = formatPreview(wt(), 24000);
    expect(out).toContain("Git diff (worktree, ");
    expect(out).toContain("a.txt +1 -0");
    expect(out).toMatch(/size: \d+ \/ 24000/);
  });

  it("formatOversize lists up to 10 largest files first", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`f${i}.txt`] = "";
    commitBase({ "a.txt": "a\n" });
    for (let i = 0; i < 12; i++) write(`f${i}.txt`, "x\n".repeat(i + 1)); // untracked: not captured
    git("add", ".");
    for (let i = 0; i < 12; i++) write(`f${i}.txt`, "x\n".repeat(2000 + i * 100));
    const c = wt();
    expect(c.artifact.length).toBeGreaterThan(24000);
    const out = formatOversize(c, 24000);
    expect(out).toContain("24000");
    expect(out).toContain("--path");
    const listed = out.split("\n").filter((l) => /^f\d+\.txt /.test(l));
    expect(listed).toHaveLength(10);
    expect(listed[0]).toMatch(/^f11\.txt /);
  });

  it("formatOversize ends with the default hint, or the one given", () => {
    commitBase({ "a.txt": "a\n" });
    write("a.txt", "x\n".repeat(3000));
    const c = wt();
    expect(formatOversize(c, 24000).endsWith("scope it with --path <file>")).toBe(true);
    const hint = "scope it with the paths argument (literal root-relative files)";
    expect(formatOversize(c, 24000, hint).endsWith(hint)).toBe(true);
  });
});

describe("workspaceOf", () => {
  it("returns the repo top-level from a subdirectory", () => {
    mkdirSync(join(dir, "sub"));
    expect(workspaceOf(join(dir, "sub"))).toBe(realpathSync(dir));
  });
  it("returns the real path outside a repo", () => {
    const plain = mkdtempSync(join(tmpdir(), "council-nogit-"));
    try { expect(workspaceOf(plain)).toBe(realpathSync(plain)); } finally { rmSync(plain, { recursive: true, force: true }); }
  });
  it("keeps a trailing space in the checkout directory name", () => {
    const repo = join(dir, "repo ");
    mkdirSync(join(repo, "sub"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    expect(workspaceOf(join(repo, "sub"))).toBe(realpathSync(repo));
  });
});

describe("strictWorkspaceOf", () => {
  const touch = () => { commitBase({ "a.txt": "a\n" }); mkdirSync(join(dir, "sub")); };

  it("returns the real top-level from a subdirectory and through a symlink", () => {
    touch();
    expect(strictWorkspaceOf(join(dir, "sub"))).toBe(realpathSync(dir));
    const link = join(tmpdir(), `council-gd-link-${process.pid}`);
    symlinkSync(dir, link);
    try { expect(strictWorkspaceOf(link)).toBe(realpathSync(dir)); } finally { rmSync(link, { force: true }); }
  });

  it("separates worktrees of one repo and a nested repo", () => {
    touch();
    const wtDir = join(tmpdir(), `council-gd-wt-${process.pid}`);
    git("worktree", "add", "-q", "-b", "other", wtDir);
    try {
      expect(strictWorkspaceOf(wtDir)).toBe(realpathSync(wtDir));
      expect(strictWorkspaceOf(wtDir)).not.toBe(strictWorkspaceOf(dir));
    } finally { rmSync(wtDir, { recursive: true, force: true }); }
    const nested = join(dir, "nested");
    mkdirSync(nested);
    execFileSync("git", ["init", "-q"], { cwd: nested });
    expect(strictWorkspaceOf(nested)).toBe(realpathSync(nested));
  });

  it("ignores inherited GIT_* variables", () => {
    touch();
    const other = mkdtempSync(join(tmpdir(), "council-gd-other-"));
    execFileSync("git", ["init", "-q"], { cwd: other });
    const saved = { ...process.env };
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    process.env.GIT_CEILING_DIRECTORIES = join(dir, "..");
    try { expect(strictWorkspaceOf(join(dir, "sub"))).toBe(realpathSync(dir)); }
    finally {
      for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("falls back to the realpath of a plain directory", () => {
    const plain = mkdtempSync(join(tmpdir(), "council-gd-plain-"));
    try { expect(strictWorkspaceOf(plain)).toBe(realpathSync(plain)); } finally { rmSync(plain, { recursive: true, force: true }); }
  });

  it("fails closed for a linked worktree whose admin dir is missing", () => {
    touch();
    const wtDir = join(tmpdir(), `council-gd-wt-gone-${process.pid}`);
    git("worktree", "add", "-q", "-b", "gone", wtDir);
    rmSync(join(dir, ".git", "worktrees"), { recursive: true, force: true });
    try { expect(() => strictWorkspaceOf(wtDir)).toThrow(WorkspaceError); } finally { rmSync(wtDir, { recursive: true, force: true }); }
  });

  it("treats only git's discovery miss as outside git, not other 'not a git repository' errors", () => {
    // Older git words a broken worktree link as `not a git repository: '<path>'`.
    const bin = mkdtempSync(join(tmpdir(), "council-gd-fakegit-"));
    writeFileSync(join(bin, "git"), "#!/bin/sh\necho \"fatal: not a git repository: '/x/.git/worktrees/y'\" >&2\nexit 128\n");
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = bin;
    try { expect(() => strictWorkspaceOf(dir)).toThrow(WorkspaceError); }
    finally { process.env.PATH = saved; rmSync(bin, { recursive: true, force: true }); }
  });

  it("throws WorkspaceError when git cannot run", () => {
    touch();
    const saved = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try { expect(() => strictWorkspaceOf(dir)).toThrow(WorkspaceError); } finally { process.env.PATH = saved; }
  });
});

describe("captureDiff strict", () => {
  it("--no-textconv shows the original text only when strict", () => {
    commitBase({ "a.txt": "hello\n", ".gitattributes": "*.txt diff=up\n" });
    git("config", "diff.up.textconv", "tr a-z A-Z <");
    write("a.txt", "hello\nworld\n");
    expect(wt().artifact).toContain("+WORLD");
    const strict = captureDiff({ selector: "worktree", paths: [] }, dir, { strict: true });
    expect(strict.artifact).toContain("+world");
    expect(strict.artifact).not.toContain("+WORLD");
  });
  it("a submodule stays a commit line even with diff.submodule=diff (capture and recheck)", () => {
    commitBase({ "a.txt": "a\n" });
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const sg = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: sub });
    sg("init", "-q"); writeFileSync(join(sub, "s.txt"), "s\n"); sg("add", "."); sg("commit", "-qm", "s");
    git("add", "sub"); git("commit", "-qm", "gitlink");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(sub, "s.txt"), "s\nSECRET\n"); sg("commit", "-qam", "secret");
    git("config", "diff.submodule", "diff");
    expect(git("diff", "HEAD")).toContain("SECRET");
    const cap = captureDiff({ selector: "worktree", paths: [] }, dir, { strict: true });
    expect(cap.artifact).toContain("Subproject commit");
    expect(cap.artifact).not.toContain("SECRET");
    expect(captureRecheck({ baseSha: base, paths: ["sub"], renames: [] }, dir, realpathSync(dir)).patch).not.toContain("SECRET");
  });
});

describe("strict git env", () => {
  const withGitEnv = (other: string, fn: () => void) => {
    const saved = { ...process.env };
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try { fn(); } finally {
      for (const k of ["GIT_DIR", "GIT_WORK_TREE"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  };
  let other: string;
  beforeEach(() => {
    other = mkdtempSync(join(tmpdir(), "council-gd-envother-"));
    const og = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: other });
    og("init", "-q");
    writeFileSync(join(other, "o.txt"), "o\n"); og("add", "."); og("commit", "-qm", "o");
    og("tag", "only-in-other");
    writeFileSync(join(other, "o.txt"), "o\nOTHER\n");
  });
  afterEach(() => rmSync(other, { recursive: true, force: true }));

  it("strict ref detection and capture ignore inherited GIT_* and stay in the checked workspace", () => {
    commitBase({ "a.txt": "a\n" });
    write("a.txt", "a\nMINE\n");
    withGitEnv(other, () => {
      expect(isCommitRef("only-in-other", dir, true)).toBe(false);
      expect(resolveDiffCandidate({ token: "only-in-other", index: 0 }, [], undefined, dir, undefined, true).selector).toBeUndefined();
      expect(hasUncommittedChanges(dir, [], { strict: true })).toBe(true);
      const cap = captureDiff({ selector: "worktree", paths: [] }, dir, { strict: true, workspace: realpathSync(dir) });
      expect(cap.artifact).toContain("+MINE");
      expect(cap.artifact).not.toContain("OTHER");
    });
  });

  it("refuses a capture whose top-level is not the policy-checked workspace", () => {
    commitBase({ "a.txt": "a\n" });
    write("a.txt", "a\nMINE\n");
    expect(() => captureDiff({ selector: "worktree", paths: [] }, dir, { strict: true, workspace: realpathSync(other) })).toThrow(GitDiffError);
  });
});

describe("isInsideGitWorktree", () => {
  it("is true at a repo's root and below, false in a plain directory", () => {
    mkdirSync(join(dir, "sub"));
    expect(isInsideGitWorktree(dir)).toBe(true);
    expect(isInsideGitWorktree(join(dir, "sub"))).toBe(true);
    const plain = mkdtempSync(join(tmpdir(), "council-gd-plain2-"));
    try { expect(isInsideGitWorktree(plain)).toBe(false); } finally { rmSync(plain, { recursive: true, force: true }); }
  });
});

describe("captureRecheck", () => {
  let base: string;
  const rc = (paths = ["a.ts"], renames: string[] = [], sha = base, ws = realpathSync(dir)) => captureRecheck({ baseSha: sha, paths, renames }, dir, ws);
  beforeEach(() => {
    commitBase({ "a.ts": "keep\nend\n", "z.ts": "z\n" });
    write("a.ts", "keep\nrisky\nend\n");
    git("commit", "-qam", "B");
    base = git("rev-parse", "HEAD");
  });

  it("captures unstaged, staged and committed fixes as ok", () => {
    write("a.ts", "keep\nsafe\nend\n");
    expect(rc().states["a.ts"]).toBe("ok");
    expect(rc().patch).toContain("+safe");
    git("add", "a.ts");
    expect(rc().patch).toContain("+safe");
    git("commit", "-qm", "fix");
    const c = rc();
    expect(c.states["a.ts"]).toBe("ok");
    expect(c.patch).toContain("-risky");
    expect(c.headSha).toBe(git("rev-parse", "HEAD"));
  });
  it.each(["\r", "\u2028"])("splits sections only at LF: a changed line holding %j then `diff --git ` stays whole", (sep) => {
    write("a.ts", `keep\nrisky${sep}diff --git a/zz b/zz\nend\n`);
    const c = rc();
    expect(c.files).toEqual(parseUnifiedDiff(c.patch));
    expect(c.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(c.files[0].hunks[0].lines.map((l) => l.text)).toContain(`risky${sep}diff --git a/zz b/zz`);
  });
  it.each(["++ /dev/null", "Binary files a and b differ"])("an added line %j is content, not a section header", (line) => {
    write("a.ts", `keep\n${line}\nend\n`);
    expect(rc().states["a.ts"]).toBe("ok");
  });
  it("returns its parsed sections: destinations match the states; renames keep their source; deleted and moved paths are removed", () => {
    write("a.ts", "keep\nsafe\nend\n");
    const c = rc();
    expect(c.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(c.files).toEqual(parseUnifiedDiff(c.patch));
    write("z.ts", "1\n2\n3\n4\n5\n6\n");
    git("commit", "-qam", "bigger z");
    const base2 = git("rev-parse", "HEAD");
    git("mv", "z.ts", "y.ts");
    write("y.ts", "1\n2\n3\n4\n5\n6\n7\n");
    const r = rc(["y.ts"], ["z.ts"], base2);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ path: "y.ts", oldPath: "z.ts" });
    expect(r.states["y.ts"]).toBe("ok");
    rmSync(join(dir, "a.ts"));
    git("mv", "y.ts", "w.ts");
    const d = rc(["a.ts", "z.ts"]);
    expect([d.states["a.ts"], d.states["z.ts"]]).toEqual(["removed", "removed"]);
  });
  it("shifts hunk numbers on inserted lines and ignores unselected files", () => {
    write("a.ts", "new1\nnew2\nkeep\nrisky\nend\nfix\n");
    write("z.ts", "z\nother\n");
    const c = rc();
    expect(c.patch).toContain("+fix");
    expect(c.patch).not.toContain("other");
    expect(c.patch).not.toContain("z.ts");
  });
  it("compares against the pinned base even when a branch ref moves", () => {
    git("checkout", "-qb", "work");
    write("a.ts", "keep\nrisky\nend\nx\n");
    git("commit", "-qam", "later");
    git("branch", "-f", "main", "HEAD");
    expect(rc().patch).toContain("+x");
    expect(rc().patch).not.toMatch(/^[-+]risky/m);
  });
  it("reverted, removed and moved paths", () => {
    git("checkout", "-q", "HEAD~1", "--", "a.ts");
    write("a.ts", "keep\nrisky\nend\n"); // back to the base content
    expect(rc().states["a.ts"]).toBe("reverted");
    rmSync(join(dir, "a.ts"));
    expect(rc().states["a.ts"]).toBe("removed");
    git("checkout", "-q", "--", "a.ts");
    git("mv", "a.ts", "b.ts");
    expect(rc().states["a.ts"]).toBe("removed");
  });
  it("binary, untracked and non-regular replacements", () => {
    write("a.ts", Buffer.from([0, 1, 2, 0, 255]));
    expect(rc().states["a.ts"]).toBe("binary");
    write("a.ts", "keep\nrisky\nend\nmore\n");
    git("rm", "-q", "--cached", "a.ts");
    expect(rc().states["a.ts"]).toBe("untracked");
    git("add", "a.ts");
    rmSync(join(dir, "a.ts"));
    symlinkSync("z.ts", join(dir, "a.ts"));
    expect(rc().states["a.ts"]).toBe("non-regular");
  });
  it("follows a recorded rename through its source path", () => {
    git("mv", "a.ts", "b.ts");
    write("b.ts", "keep\nsafe\nend\n");
    const c = rc(["b.ts"], ["a.ts"]);
    expect(c.states["b.ts"]).toBe("ok");
    expect(c.patch).toContain("rename from a.ts");
  });
  it("throws for a missing base, a bad sha and a different workspace", () => {
    expect(() => rc(["a.ts"], [], "0".repeat(40))).toThrow(/saved base commit 0000000 is not available/);
    expect(() => rc(["a.ts"], [], "--output=x")).toThrow(GitDiffError);
    expect(() => rc(["a.ts"], [], base, realpathSync(tmpdir()))).toThrow(GitDiffError);
  });
  it("an absent worktree path is removed even when git still emits a base-to-index patch (sparse / skip-worktree)", () => {
    write("a.ts", "keep\nsafe\nend\n");
    git("add", "a.ts");
    git("update-index", "--skip-worktree", "a.ts");
    rmSync(join(dir, "a.ts"));
    expect(rc().states["a.ts"]).toBe("removed");
  });
  it.skipIf(process.platform === "win32")("matches a selected path that git quotes in the header (tab, double quote)", () => {
    for (const name of ['q"x.ts', "t\tx.ts"]) {
      write(name, "one\n"); git("add", "--", name); git("commit", "-qm", `add ${name}`);
      const b = git("rev-parse", "HEAD");
      write(name, "one\ntwo\n");
      expect(rc([name], [], b).states[name]).toBe("ok");
    }
  });
  it.skipIf(process.platform === "win32")("runs every git command with lazy fetch disabled and optional locks off", () => {
    const fake = mkdtempSync(join(tmpdir(), "council-gd-fakegit-"));
    const log = join(fake, "log");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(fake, "git"), `#!/bin/sh\nprintf '%s %s %s\\n' "\${GIT_NO_LAZY_FETCH:-unset}" "\${GIT_OPTIONAL_LOCKS:-unset}" "$*" >> "${log}"\nexec "${real}" "$@"\n`);
    chmodSync(join(fake, "git"), 0o755);
    const saved = { path: process.env.PATH, lazy: process.env.GIT_NO_LAZY_FETCH };
    process.env.PATH = `${fake}:${saved.path}`;
    process.env.GIT_NO_LAZY_FETCH = "0"; // an inherited value must not win
    try {
      write("a.ts", "keep\nsafe\nend\n");
      rc();
      const lines = readFileSync(log, "utf8").trim().split("\n");
      expect(lines.length).toBeGreaterThan(2);
      for (const l of lines) expect(l.startsWith("1 0 "), l).toBe(true);
      expect(lines.find((l) => / diff /.test(l))).toContain("diff.autoRefreshIndex=false");
    } finally {
      process.env.PATH = saved.path;
      if (saved.lazy === undefined) delete process.env.GIT_NO_LAZY_FETCH; else process.env.GIT_NO_LAZY_FETCH = saved.lazy;
      rmSync(fake, { recursive: true, force: true });
    }
  });
  it("never writes the index, even for a stat-dirty file", () => {
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, "a.ts"), later, later);
    const before = readFileSync(join(dir, ".git", "index"));
    expect(rc().states["a.ts"]).toBe("reverted");
    expect(readFileSync(join(dir, ".git", "index")).equals(before)).toBe(true);
  });
  it("ignores GIT_DIR / GIT_WORK_TREE pointing at a sibling repo", () => {
    const sib = mkdtempSync(join(tmpdir(), "council-gd-sib-"));
    const saved = { d: process.env.GIT_DIR, w: process.env.GIT_WORK_TREE };
    try {
      execFileSync("git", ["init", "-q"], { cwd: sib });
      writeFileSync(join(sib, "a.ts"), "SIBLING\n");
      process.env.GIT_DIR = join(sib, ".git"); process.env.GIT_WORK_TREE = sib;
      write("a.ts", "keep\nmine\nend\n");
      const c = rc();
      expect(c.patch).toContain("+mine");
      expect(c.patch).not.toContain("SIBLING");
    } finally {
      if (saved.d === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.d;
      if (saved.w === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = saved.w;
      rmSync(sib, { recursive: true, force: true });
    }
  });
});

describe("async worktree probes", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // A stub git that records its pid and hangs ignoring SIGTERM (SIG_IGN survives exec); `exec` so the sleep is the pid itself (no orphan holding the pipe).
  const hang = () => {
    const bin = mkdtempSync(join(tmpdir(), "council-gd-hang-"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\ntrap '' TERM\necho $$ > "${bin}/pid"\nexec /bin/sleep 30\n`);
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = bin;
    return { pid: () => Number(readFileSync(join(bin, "pid"), "utf8")), done: () => { process.env.PATH = saved; rmSync(bin, { recursive: true, force: true }); } };
  };
  const repo = () => { commitBase({ "a.txt": "a\n" }); mkdirSync(join(dir, "sub")); };

  it("inside / outside and the real top-level", async () => {
    repo();
    expect(await isInsideGitWorktreeAsync(dir)).toBe(true);
    expect(await isInsideGitWorktreeAsync(join(dir, "sub"))).toBe(true);
    const plain = mkdtempSync(join(tmpdir(), "council-gd-plain-"));
    try {
      expect(await isInsideGitWorktreeAsync(plain)).toBe(false);
      expect(await strictWorkspaceOfAsync(plain)).toBeNull(); // a discovery miss stays distinct (no cwd fallback)
    } finally { rmSync(plain, { recursive: true, force: true }); }
    expect(await strictWorkspaceOfAsync(join(dir, "sub"))).toBe(realpathSync(dir));
    const link = join(tmpdir(), `council-gd-alink-${process.pid}`);
    symlinkSync(dir, link);
    try { expect(await strictWorkspaceOfAsync(link)).toBe(realpathSync(dir)); } finally { rmSync(link, { force: true }); }
  });

  it("fails closed for a linked worktree whose admin dir is missing", async () => {
    repo();
    const wtDir = join(tmpdir(), `council-gd-awt-gone-${process.pid}`);
    git("worktree", "add", "-q", "-b", "gone", wtDir);
    rmSync(join(dir, ".git", "worktrees"), { recursive: true, force: true });
    try { await expect(strictWorkspaceOfAsync(wtDir)).rejects.toThrow(WorkspaceError); } finally { rmSync(wtDir, { recursive: true, force: true }); }
  });

  it("ignores inherited GIT_* variables", async () => {
    repo();
    const other = mkdtempSync(join(tmpdir(), "council-gd-other-"));
    execFileSync("git", ["init", "-q"], { cwd: other });
    const saved = { d: process.env.GIT_DIR, w: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try { expect(await strictWorkspaceOfAsync(dir)).toBe(realpathSync(dir)); }
    finally {
      if (saved.d === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.d;
      if (saved.w === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = saved.w;
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("a hung git times out as a WorkspaceError and is killed", async () => {
    const h = hang();
    try {
      const t0 = Date.now();
      await expect(strictWorkspaceOfAsync(dir, { timeoutMs: 1500 })).rejects.toThrow(new WorkspaceError("git rev-parse --show-toplevel timed out after 1500ms"));
      expect(Date.now() - t0).toBeLessThan(4500);
      await sleep(100);
      expect(alive(h.pid())).toBe(false);
    } finally { h.done(); }
  });

  it("an abort rejects with an AbortError (not a WorkspaceError) and kills the child", async () => {
    const h = hang();
    try {
      const ac = new AbortController();
      // Abort only once the stub git has started (it writes its pid), however loaded the machine is.
      const watch = setInterval(() => { try { h.pid(); ac.abort(); } catch { /* not started yet */ } }, 10);
      const e = await isInsideGitWorktreeAsync(dir, { signal: ac.signal, timeoutMs: 10_000 }).catch((x) => x).finally(() => clearInterval(watch));
      expect(e.name).toBe("AbortError");
      expect(e).not.toBeInstanceOf(WorkspaceError);
      for (let i = 0; i < 100 && alive(h.pid()); i++) await sleep(20); // the kill is asynchronous
      expect(alive(h.pid())).toBe(false);
    } finally { h.done(); }
  });

  it("an abort kills git's whole process tree and settles even when a helper holds git's stderr", async () => {
    // A helper (e.g. a slow fsmonitor hook) inherits git's stdout/stderr, so the pipes stay open after git itself dies.
    const bin = mkdtempSync(join(tmpdir(), "council-gd-tree-"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\n/bin/sleep 30 &\necho $! > "${bin}/child"\necho $$ > "${bin}/pid"\nexec /bin/sleep 30\n`);
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = bin;
    const pidOf = (f: string) => Number(readFileSync(join(bin, f), "utf8"));
    try {
      const ac = new AbortController();
      let abortedAt = 0;
      const watch = setInterval(() => { try { pidOf("pid"); abortedAt = Date.now(); ac.abort(); clearInterval(watch); } catch { /* not started yet */ } }, 10);
      const e = await isInsideGitWorktreeAsync(dir, { signal: ac.signal, timeoutMs: 20_000 }).catch((x) => x).finally(() => clearInterval(watch));
      expect(e.name).toBe("AbortError");
      expect(Date.now() - abortedAt).toBeLessThan(2000);
      for (let i = 0; i < 100 && (alive(pidOf("child")) || alive(pidOf("pid"))); i++) await sleep(20);
      expect(alive(pidOf("pid")), "git").toBe(false);
      expect(alive(pidOf("child")), "the helper git started").toBe(false);
    } finally {
      for (const f of ["pid", "child"]) { try { process.kill(pidOf(f), "SIGKILL"); } catch { /* gone */ } }
      process.env.PATH = saved; rmSync(bin, { recursive: true, force: true });
    }
  });

  it("the sync probe takes an optional timeout and SIGKILLs a git that ignores SIGTERM", () => {
    const h = hang();
    const t0 = Date.now();
    try {
      expect(() => strictWorkspaceOf(dir, 1500)).toThrow(new WorkspaceError("git rev-parse --show-toplevel timed out after 1500ms"));
      expect(Date.now() - t0).toBeLessThan(4500);
      expect(alive(h.pid())).toBe(false);
    }
    finally { h.done(); }
    expect(existsSync(dir)).toBe(true);
  });
});

describe("validateIncludedPaths", () => {
  it("normalises, and refuses duplicates, too many, empty and unsafe paths", () => {
    expect(validateIncludedPaths(["./-name"])).toEqual(["-name"]);
    expect(validateIncludedPaths(["*.ts"])).toEqual(["*.ts"]);
    expect(() => validateIncludedPaths(["a", "a"])).toThrow(GitDiffError);
    expect(() => validateIncludedPaths(["a", "./a"])).toThrow(GitDiffError);
    expect(() => validateIncludedPaths(Array.from({ length: 33 }, (_, i) => `f${i}`))).toThrow(GitDiffError);
    expect(validateIncludedPaths(Array.from({ length: 32 }, (_, i) => `f${i}`))).toHaveLength(32);
    expect(() => validateIncludedPaths([])).toThrow(GitDiffError);
    for (const bad of ["../x", "src/../x", "/etc/passwd", "C:x", "a\u0001b", "", ".", "src/.GIT/x"]) {
      expect(() => validateIncludedPaths([bad]), JSON.stringify(bad)).toThrow(GitDiffError);
    }
  });
});

describe("capture leaves the index byte-identical", () => {
  const sha = () => createHash("sha256").update(readFileSync(join(dir, ".git", "index"))).digest("hex");
  it("for captureDiff and captureDiffAsync", async () => {
    commitBase({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    write("c.txt", "c2\n"); git("add", "c.txt");
    const future = new Date(Date.now() + 3600_000);
    utimesSync(join(dir, "a.txt"), future, future); // stat-stale, content unchanged
    const before = sha();
    captureDiff({ selector: "worktree", paths: [] }, dir);
    expect(sha()).toBe(before);
    await captureDiffAsync({ selector: "worktree", paths: [] }, dir);
    expect(sha()).toBe(before);
  });
});

describe("renderAddition", () => {
  // Git's own section for the same new file: `git add -N` in a throwaway repo, the `index` line removed.
  const gitSection = (name: string, content: string | Buffer, mode = 0o644): string => {
    const scratch = mkdtempSync(join(tmpdir(), "council-ra-"));
    try {
      const g = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { cwd: scratch, encoding: "utf8" });
      g("init", "-q", "-b", "main"); writeFileSync(join(scratch, "base"), "b\n"); g("add", "base"); g("commit", "-qm", "i");
      mkdirSync(join(scratch, ...name.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(scratch, name), content, { mode }); chmodSync(join(scratch, name), mode);
      g("add", "-N", "--", name);
      return g("-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/").replace(/^index .*\n/m, "");
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  };
  const cases: Array<[string, string, string, number?]> = [
    ["plain", "src/new.ts", "a\nb\n"],
    ["no final newline", "q", "q"],
    ["space in name", "sp ace.ts", "x\n"],
    ["quote in name", 'q"b.ts', "x\n"],
    ["unicode name", "café.ts", "x\n"],
    ["CRLF", "crlf.txt", "a\r\nb\r\n"],
    ["BOM", "bom.txt", "\ufeffa\nb\n"],
    ["empty", "e", ""],
    ["executable", "run.sh", "#!/bin/sh\n", 0o755],
  ];
  for (const [label, name, text, mode] of cases) {
    it(`matches git for: ${label}`, () => {
      const exec = mode === 0o755;
      const got = renderAddition(name, text, exec);
      expect(got).toBe(gitSection(name, text, mode));
      if (text) expect(parseUnifiedDiff(got)[0]).toMatchObject({ path: name });
    });
  }
  it("renders the exact strings of the plan", () => {
    expect(renderAddition("src/new.ts", "a\nb\n")).toBe("diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n");
    expect(renderAddition("q", "q")).toContain("@@ -0,0 +1 @@\n+q\n\\ No newline at end of file\n");
    expect(renderAddition("sp ace.ts", "x\n")).toContain("+++ b/sp ace.ts\t\n");
    const quoted = renderAddition('q"b.ts', "x\n");
    expect(quoted).toContain('diff --git "a/q\\"b.ts" "b/q\\"b.ts"');
    expect(quoted).toContain('+++ "b/q\\"b.ts"');
    expect(renderAddition("café.ts", "x\n")).toContain("diff --git a/café.ts b/café.ts");
    expect(renderAddition("c.txt", "a\r\nb\r\n")).toContain("+a\r\n+b\r\n");
    expect(renderAddition("e", "")).toBe("diff --git a/e b/e\nnew file mode 100644\n");
    expect(patchFiles(renderAddition("e", ""))).toMatchObject([{ path: "e", adds: 0, binary: false }]);
  });
});

describe("captureDiff includeUntracked", () => {
  const sha = () => createHash("sha256").update(readFileSync(join(dir, ".git", "index"))).digest("hex");
  const inc = (paths: string[], cwd = dir) => captureDiff({ selector: "worktree", paths, includeUntracked: true }, cwd);
  const slice = (c: ReturnType<typeof inc>) => c.artifact.slice(c.source.patchRange!.start, c.source.patchRange!.end);
  const refused = (paths: string[], needle: string) => {
    let e: unknown;
    try { inc(paths); } catch (x) { e = x; }
    expect(e, paths.join()).toBeInstanceOf(GitDiffError);
    expect((e as Error).message).toContain(needle);
    return (e as Error).message;
  };
  const traced = (f: () => void): string => {
    const trace = join(dir, "..", `trace-${process.pid}-${Date.now()}`);
    const before = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    try { f(); return readFileSync(trace, "utf8"); } finally { if (before === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = before; rmSync(trace, { force: true }); }
  };

  it("an untracked-only file is read, never diffed, never staged", () => {
    commitBase({ "a.txt": "a\n", "keep.txt": "k\n" });
    mkdirSync(join(dir, "src")); write("src/new.ts", "x\ny\n");
    write("keep.txt", "k2\n"); git("add", "keep.txt"); // an unrelated staged change
    const before = sha();
    let c!: ReturnType<typeof inc>;
    const trace = traced(() => { c = inc(["src/new.ts"]); });
    expect(trace).not.toMatch(/git (-c \S+ )*diff /);
    expect(trace).not.toContain("--numstat");
    expect(c.files).toEqual([{ path: "src/new.ts", adds: 2, dels: 0, binary: false, patchChars: expect.any(Number) }]);
    expect(c.source.untrackedAdded).toEqual(["src/new.ts"]);
    expect(c.source.omitted.untracked).toEqual([]);
    expect(slice(c)).toBe(renderAddition("src/new.ts", "x\ny\n"));
    expect(sha()).toBe(before);
    expect(git("diff", "--cached", "--name-only")).toBe("keep.txt");
  });
  it("a whole untracked folder is added once and not listed as omitted", () => {
    commitBase({ "a.txt": "a\n" });
    mkdirSync(join(dir, "src/feat"), { recursive: true }); write("src/feat/new.ts", "n\n");
    const c = inc(["src/feat/new.ts"]);
    expect(c.files.map((f) => f.path)).toEqual(["src/feat/new.ts"]);
    expect(c.source.omitted.untracked).toEqual([]);
  });
  it("mixed: git's patch of the tracked file, then the addition, in request order", () => {
    commitBase({ "a.ts": "a\n" });
    write("a.ts", "a\nmore\n"); write("b.ts", "b\n");
    const c = inc(["b.ts", "a.ts"]);
    const gitPatch = git("-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--", "a.ts") + "\n";
    expect(slice(c)).toBe(gitPatch + renderAddition("b.ts", "b\n"));
    expect(c.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  });
  it("from a subdirectory the root-relative paths give the same result", () => {
    commitBase({ "a.txt": "a\n" });
    mkdirSync(join(dir, "src")); write("src/new.ts", "n\n");
    expect(slice(inc(["src/new.ts"], join(dir, "src")))).toBe(slice(inc(["src/new.ts"])));
  });
  it("refuses unsafe or unclassifiable paths, naming each, with a GitDiffError", () => {
    commitBase({ "a.txt": "a\n", "gone.txt": "g\n", ".gitignore": "ignored.log\n" });
    write("ignored.log", "i\n"); write("nul.bin", Buffer.from([0x61, 0, 0x62])); write("bad.txt", Buffer.from([0xc3, 0x28]));
    symlinkSync(join(dir, "a.txt"), join(dir, "link.ts")); mkdirSync(join(dir, "adir")); write("adir/f.ts", "f\n");
    git("rm", "-q", "--cached", "gone.txt"); write("gone.txt", "again\n");
    expect(refused(["ignored.log"], "--context-file")).toContain("ignored.log");
    refused(["nul.bin"], "nul.bin");
    refused(["bad.txt"], "invalid UTF-8");
    refused(["link.ts"], "symlink");
    refused(["adir"], "adir");
    refused(["missing.ts"], "missing.ts");
    refused(["gone.txt"], "staged deletion");
    refused(["../x"], "..");
  });
  it("refuses a HEAD file now a directory, staged or not, so no unnamed descendant is reviewed", () => {
    commitBase({ "a.txt": "a\n", "x": "x\n", "y": "y\n" });
    git("rm", "-q", "--cached", "x"); rmSync(join(dir, "x")); mkdirSync(join(dir, "x")); write("x/staged.ts", "s\n"); git("add", "x/staged.ts");
    rmSync(join(dir, "y")); mkdirSync(join(dir, "y")); write("y/new.ts", "n\n");
    expect(refused(["x"], "a directory")).not.toContain("x/staged.ts");
    refused(["y"], "a directory");
  });
  it("refuses a staged deletion recreated under an ignore rule as ignored", () => {
    commitBase({ "a.txt": "a\n", "gone.log": "g\n" });
    git("rm", "-q", "--cached", "gone.log"); write(".gitignore", "*.log\n");
    refused(["gone.log"], "ignored by git; use --context-file");
  });
  it("an over-size addition is an over-size capture listing its bytes, not an error", () => {
    commitBase({ "a.txt": "a\n" });
    write("big.txt", "x".repeat(72_001));
    const c = inc(["big.txt"]);
    expect(c.overflow).toBe(true);
    expect(formatOversize(c, 24000)).toContain("big.txt 72001 bytes");
  });
  it("an empty file captures with no text hunks", () => {
    commitBase({ "a.txt": "a\n" });
    write("e.txt", "");
    const c = inc(["e.txt"]);
    expect(slice(c)).toBe("diff --git a/e.txt b/e.txt\nnew file mode 100644\n");
    expect(parseUnifiedDiff(slice(c)).some((f) => f.hunks.length)).toBe(false);
  });
  it("overflow never runs numstat and lists each addition and unknown tracked sizes", () => {
    commitBase({ "t.txt": "t\n" });
    write("t.txt", "line\n".repeat(1_800_000)); // > 8 MiB of diff
    write("n.txt", "n\n");
    let c!: ReturnType<typeof inc>;
    const trace = traced(() => { c = inc(["t.txt", "n.txt"]); });
    expect(trace).not.toContain("--numstat");
    expect(c.overflow).toBe(true);
    const text = formatOversize(c, 24000);
    expect(text).toContain("n.txt 2 bytes");
    expect(text).toContain("t.txt unknown");
  });
  it("captureDiffAsync rejects with an AbortError when aborted during the read", async () => {
    commitBase({ "a.txt": "a\n" });
    write("n.txt", "n\n");
    const ac = new AbortController();
    const p = captureDiffAsync({ selector: "worktree", paths: ["n.txt"], includeUntracked: true }, dir, { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
  it("without the opt-in a named untracked file stays omitted, and the error hints at the flag", () => {
    commitBase({ "a.txt": "a\n" });
    write("n.txt", "n\n");
    expect(() => wt(["n.txt"])).toThrow(/no changes to review \(untracked files are not included: n\.txt\) \(add --include-untracked to review them\)$/);
    write("a.txt", "a2\n");
    const c = wt(["a.txt", "n.txt"]);
    expect(c.source.omitted.untracked).toEqual(["n.txt"]);
    expect(c.source.includeUntracked).toBeUndefined();
    expect(formatPreview(c, 24000)).toContain("omitted untracked: n.txt (add --include-untracked to review them)");
  });
});

describe("captureRecheck with an untracked manifest", () => {
  const sha = () => createHash("sha256").update(readFileSync(join(dir, ".git", "index"))).digest("hex");
  let base: string;
  const rc = (paths = ["src/new.ts"], untrackedAdded = ["src/new.ts"]) => captureRecheck({ baseSha: base, paths, renames: [], untrackedAdded }, dir, realpathSync(dir));
  const once = (patch: string) => patch.split("diff --git a/src/new.ts").length - 1;
  beforeEach(() => {
    commitBase({ "a.ts": "a\n" });
    base = git("rev-parse", "HEAD");
    mkdirSync(join(dir, "src")); write("src/new.ts", "n1\nn2\n");
  });

  it("is ok, with the file once in the patch, while untracked, after staging and after a commit; the index stays identical", () => {
    const section = renderAddition("src/new.ts", "n1\nn2\n");
    let before = sha();
    let r = rc();
    expect([r.states["src/new.ts"], once(r.patch), r.patch]).toEqual(["ok", 1, section]);
    expect(sha()).toBe(before);
    git("add", "src/new.ts");
    before = sha();
    r = rc();
    expect([r.states["src/new.ts"], once(r.patch)]).toEqual(["ok", 1]);
    expect(sha()).toBe(before);
    git("commit", "-qm", "add");
    r = rc();
    expect([r.states["src/new.ts"], once(r.patch)]).toEqual(["ok", 1]);
  });
  it("returns equal files and an ok state while untracked, after staging and after a commit; the index stays identical", () => {
    const section = parseUnifiedDiff(renderAddition("src/new.ts", "n1\nn2\n"));
    const before = sha();
    expect(rc().files).toEqual(section);
    git("add", "src/new.ts");
    expect(rc().files).toEqual(section);
    git("commit", "-qm", "add");
    const r = rc();
    expect([r.files, r.states["src/new.ts"]]).toEqual([section, "ok"]);
    expect(sha()).not.toBe(before); // the commit itself moves the index; a capture alone never does (above)
  });
  it("mixes with a tracked path: git's diff for it, then the addition", () => {
    write("a.ts", "a\nb\n");
    const r = rc(["a.ts", "src/new.ts"]);
    expect(r.states).toEqual({ "a.ts": "ok", "src/new.ts": "ok" });
    expect(r.patch.indexOf("diff --git a/a.ts")).toBeLessThan(r.patch.indexOf("diff --git a/src/new.ts"));
  });
  it("settles removed, ignored, empty, binary and unsafe paths, and refuses an over-size one", () => {
    rmSync(join(dir, "src/new.ts"));
    expect(rc().states["src/new.ts"]).toBe("removed");
    write("src/new.ts", "n\n"); write(".gitignore", "src/new.ts\n");
    expect(rc().states["src/new.ts"]).toBe("ignored");
    rmSync(join(dir, ".gitignore"));
    write("src/new.ts", "");
    expect(rc().states["src/new.ts"]).toBe("empty");
    write("src/new.ts", Buffer.from([0x61, 0, 0x62]));
    expect(rc().states["src/new.ts"]).toBe("binary");
    rmSync(join(dir, "src/new.ts")); symlinkSync(join(dir, "a.txt"), join(dir, "src/new.ts"));
    expect(rc().states["src/new.ts"]).toBe("unsafe");
    rmSync(join(dir, "src/new.ts")); write("src/new.ts", "x".repeat(72_001));
    expect(() => rc()).toThrow(GitDiffError);
  });
  it("refuses the whole recheck when a saved addition exists but cannot be opened", () => {
    chmodSync(join(dir, "src/new.ts"), 0o000);
    try { expect(() => rc()).toThrow(/src\/new\.ts.*EACCES/); } finally { chmodSync(join(dir, "src/new.ts"), 0o644); }
  });
  it("keeps the state of a file named __proto__", () => {
    write("__proto__", "p\n");
    const r = rc(["__proto__"], ["__proto__"]);
    expect(Object.hasOwn(r.states, "__proto__") && r.states["__proto__"]).toBe("ok");
  });
  it("leaves a non-manifest untracked path as untracked", () => {
    write("other.ts", "o\n");
    expect(rc(["other.ts"], []).states["other.ts"]).toBe("untracked");
  });
});

describe("captureRecheckAsync", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let base: string;
  const ws = () => realpathSync(dir);
  beforeEach(() => {
    commitBase({ "a.ts": "keep\nrisky\nend\n", "old.ts": "o1\no2\no3\no4\n" });
    base = git("rev-parse", "HEAD");
  });
  const both = async (sel: { paths: string[]; renames?: string[]; untrackedAdded?: string[] }) => {
    const full = { baseSha: base, renames: [], ...sel };
    const a = await captureRecheckAsync(full, dir, ws());
    expect(a).toEqual(captureRecheck(full, dir, ws()));
    return a;
  };

  it("matches the sync capture for a tracked fix, a rename and a removed path", async () => {
    write("a.ts", "keep\nsafe\nend\n");
    expect((await both({ paths: ["a.ts"] })).states["a.ts"]).toBe("ok");
    git("mv", "old.ts", "new.ts"); write("new.ts", "o1\no2\no3\nchanged\n");
    expect((await both({ paths: ["new.ts"], renames: ["old.ts"] })).states["new.ts"]).toBe("ok");
    rmSync(join(dir, "a.ts"));
    expect((await both({ paths: ["a.ts"] })).states["a.ts"]).toBe("removed");
  });

  it("matches the sync capture for an untracked addition before and after staging", async () => {
    mkdirSync(join(dir, "src")); write("src/new.ts", "n1\nn2\n");
    const sel = { paths: ["src/new.ts"], untrackedAdded: ["src/new.ts"] };
    expect((await both(sel)).states["src/new.ts"]).toBe("ok");
    git("add", "src/new.ts");
    expect((await both(sel)).states["src/new.ts"]).toBe("ok");
  });

  it("rejects with GitDiffError for the wrong workspace and an unknown base", async () => {
    await expect(captureRecheckAsync({ baseSha: base, paths: ["a.ts"], renames: [] }, dir, "/nowhere")).rejects.toBeInstanceOf(GitDiffError);
    await expect(captureRecheckAsync({ baseSha: "0".repeat(40), paths: ["a.ts"], renames: [] }, dir, ws())).rejects.toBeInstanceOf(GitDiffError);
  });

  it("aborting kills a hung git diff and rejects with an AbortError", async () => {
    const bin = mkdtempSync(join(tmpdir(), "council-gd-rhang-"));
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" diff "*) echo $$ > "${bin}/pid"; exec /bin/sleep 20;; esac\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      const ac = new AbortController();
      const settled = captureRecheckAsync({ baseSha: base, paths: ["a.ts"], renames: [] }, dir, ws(), ac.signal).then(() => null, (e) => e);
      for (let i = 0; i < 200 && !existsSync(join(bin, "pid")); i++) await sleep(20);
      const pid = Number(readFileSync(join(bin, "pid"), "utf8"));
      const t0 = Date.now();
      ac.abort();
      expect(((await settled) as Error).name).toBe("AbortError");
      expect(Date.now() - t0).toBeLessThan(1000);
      for (let i = 0; i < 100 && alive(pid); i++) await sleep(20);
      expect(alive(pid)).toBe(false);
    } finally { process.env.PATH = saved; rmSync(bin, { recursive: true, force: true }); }
  });
  it("settles an abort only after a git that ignores SIGTERM has exited", async () => {
    const bin = mkdtempSync(join(tmpdir(), "council-gd-rterm-"));
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" diff "*) trap '' TERM; echo $$ > "${bin}/pid"; exec /bin/sleep 20;; esac\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      const ac = new AbortController();
      const settled = captureRecheckAsync({ baseSha: base, paths: ["a.ts"], renames: [] }, dir, ws(), ac.signal).then(() => null, (e) => e);
      for (let i = 0; i < 200 && !existsSync(join(bin, "pid")); i++) await sleep(20);
      const pid = Number(readFileSync(join(bin, "pid"), "utf8"));
      ac.abort();
      expect(((await settled) as Error).name).toBe("AbortError");
      expect(alive(pid)).toBe(false); // no polling: the child is gone when the promise settles
    } finally { process.env.PATH = saved; rmSync(bin, { recursive: true, force: true }); }
  });
});

describe("signal-aware review-path helpers", () => {
  const aborted = () => { const c = new AbortController(); c.abort(); return c.signal; };
  const live = () => new AbortController().signal;

  it("isCommitRefAsync: ref true, question word false, dash token false without running git", async () => {
    commitBase({ "a.txt": "a\n" });
    expect(await isCommitRefAsync("HEAD", dir, live())).toBe(true);
    expect(await isCommitRefAsync("focus", dir, live())).toBe(false);
    expect(await isCommitRefAsync("-x", dir, aborted())).toBe(false); // never reaches git, so the aborted signal is not seen
  });

  it("resolveDiffCandidateAsync refuses a ref with --staged", async () => {
    commitBase({ "a.txt": "a\n" });
    await expect(resolveDiffCandidateAsync({ token: "HEAD", index: 0 }, [], "staged", dir, undefined, live())).rejects.toThrow(new GitDiffError("--staged and --base cannot be used together"));
    expect(await resolveDiffCandidateAsync({ token: "HEAD", index: 0 }, ["q"], undefined, dir, undefined, live())).toEqual({ selector: "base", base: "HEAD", parts: ["q"] });
    expect(await resolveDiffCandidateAsync({ token: "focus", index: 1 }, ["a", "b"], undefined, dir, undefined, live())).toEqual({ selector: undefined, base: undefined, parts: ["a", "focus", "b"] });
  });

  it("hasUncommittedChangesAsync: true after an edit, false when clean", async () => {
    commitBase({ "a.txt": "a\n" });
    expect(await hasUncommittedChangesAsync(dir, [], { strict: true, signal: live() })).toBe(false);
    write("a.txt", "b\n");
    expect(await hasUncommittedChangesAsync(dir, [], { strict: true, signal: live() })).toBe(true);
  });

  it("every helper rejects an already-aborted signal with an AbortError", async () => {
    commitBase({ "a.txt": "a\n" });
    await expect(isCommitRefAsync("HEAD", dir, aborted())).rejects.toMatchObject({ name: "AbortError" });
    await expect(resolveDiffCandidateAsync({ token: "HEAD", index: 0 }, [], undefined, dir, undefined, aborted())).rejects.toMatchObject({ name: "AbortError" });
    await expect(hasUncommittedChangesAsync(dir, [], { signal: aborted() })).rejects.toMatchObject({ name: "AbortError" });
  });
});
