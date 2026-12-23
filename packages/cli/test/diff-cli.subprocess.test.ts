import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENTRIES, runChild } from "./helpers/cli-child.js";

// Real children: what only a pipe-fed process shows. PATH holds only a `git` symlink (no member CLI is reachable).
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

let repo: string, bin: string, home: string;
const git = (...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
const write = (f: string, c: string) => writeFileSync(join(repo, f), c);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "council-dcs-repo-"));
  bin = mkdtempSync(join(tmpdir(), "council-dcs-bin-"));
  home = mkdtempSync(join(tmpdir(), "council-dcs-home-"));
  symlinkSync(GIT, join(bin, "git"));
  git("init", "-q", "-b", "main");
  write("a.txt", "a\n");
  git("add", ".");
  git("commit", "-qm", "i");
});
afterEach(() => { for (const d of [repo, bin, home]) rmSync(d, { recursive: true, force: true }); });

const cli = (args: string[], stdin: "end" | "open" | { text: string } = "end") =>
  runChild({ entry: ENTRIES.test, args, cwd: repo, env: { PATH: bin, COUNCIL_HOME: home, HOME: home }, stdin });
const M = ["--members", "claude,codex", "--no-save"];

describe("council review (real child)", () => {
  it("--diff never waits on an open, silent stdin", async () => {
    write("a.txt", "a\nb\n");
    const r = await cli(["review", "--diff", ...M], "open");
    expect(r.secs).toBeLessThan(15);
    expect(r.stderr).not.toContain("stdin had no data");
    expect(r.stderr).toContain("Council failed: no working member CLIs");
  });

  it("--file never waits on stdin held open", async () => {
    const r = await cli(["review", "--file", "a.txt", ...M], "open");
    expect(r.secs).toBeLessThan(15);
    expect(r.stderr).not.toContain("stdin had no data");
  });

  it("--file --preview prints the file, not piped stdin", async () => {
    const r = await cli(["review", "--file", "a.txt", "--preview"], { text: "STDIN TEXT" });
    expect(r.stderr).not.toContain("stdin");
    expect(r.stdout).toContain('"a.txt"');
    expect(r.stdout).not.toContain("STDIN TEXT");
  });

  it("an oversize --preview flushes its whole report to a pipe", async () => {
    for (let i = 0; i < 40; i++) write(`f${i}.txt`, "x\n".repeat(3000));
    git("add", ".");
    const r = await cli(["review", "--diff", "--preview"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("scope it with --path");
    expect(r.stdout.trimEnd().split("\n").pop()).toContain("scope it with --path");
  });
});
