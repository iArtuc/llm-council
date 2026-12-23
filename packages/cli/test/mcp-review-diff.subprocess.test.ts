import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENTRIES, launch, runChild } from "./helpers/cli-child.js";

// `council mcp --worktree` over real stdio. PATH holds only `git`, so no member CLI is reachable.
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let wt: string, bin: string, home: string, phome: string;

beforeEach(() => {
  wt = mk("council-rds-wt-"); bin = mk("council-rds-bin-"); home = mk("council-rds-home-"); phome = mk("council-rds-ph-");
  symlinkSync(GIT, join(bin, "git"));
  const git = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: wt });
  git("init", "-q", "-b", "main");
  writeFileSync(join(wt, "u.ts"), "u0\nold\nend\n");
  git("add", "."); git("commit", "-qm", "base");
  writeFileSync(join(wt, "u.ts"), "u0\nunstaged\nend\n");
});
afterEach(() => { for (const d of [wt, bin, home, phome]) rmSync(d, { recursive: true, force: true }); });

const msg = (o: unknown) => JSON.stringify({ jsonrpc: "2.0", ...(o as object) }) + "\n";

describe("council mcp --worktree (real child)", () => {
  it("stdio smoke: only JSON-RPC on stdout, review_diff listed and refusing without member CLIs", async () => {
    const h = launch({
      entry: ENTRIES.test, args: ["mcp", "--worktree", wt], cwd: tmpdir(), stdin: "open",
      env: { PATH: bin, COUNCIL_HOME: home, HOME: home, COUNCIL_TEST_POLICY_HOME: phome },
    });
    h.child.stdin!.write(
      msg({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } })
      + msg({ method: "notifications/initialized" }) + msg({ id: 2, method: "tools/list" })
      + msg({ id: 3, method: "tools/call", params: { name: "review_diff", arguments: {} } }),
    );
    await h.waitFor("stdout", /"id":3[,}]/);
    h.child.stdin!.end();
    h.child.kill("SIGTERM"); // every answer is in; mcp.ts exits 143 on it, and what it wrote is still read to EOF
    const r = await h.result;
    const lines = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const l of lines) expect(l.jsonrpc).toBe("2.0");
    expect(lines.find((l) => l.id === 2).result.tools.map((t: any) => t.name)).toContain("review_diff");
    const call = lines.find((l) => l.id === 3).result;
    expect([call.isError, call.structuredContent.code]).toEqual([true, "FAILED"]);
    expect(r.stderr).toContain("bound to worktree");
  });

  it("see it run: a missing --worktree dir with PATH=/nonexistent exits 2, stderr names --worktree, stdout empty", async () => {
    const r = await runChild({
      entry: ENTRIES.test, args: ["mcp", "--worktree", "/nonexistent-dir"], cwd: tmpdir(),
      env: { PATH: "/nonexistent", COUNCIL_HOME: home, HOME: home, COUNCIL_TEST_POLICY_HOME: phome },
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--worktree");
    expect(r.stdout).toBe("");
  });
});
