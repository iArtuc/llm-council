import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENTRIES, launcherScript, runChild } from "./helpers/cli-child.js";

const ROOT = resolve(__dirname, "../../..");
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => mkdtempSync(join(tmpdir(), p));
let repo: string, bin: string, home: string;

beforeEach(() => {
  repo = realpathSync(mk("council-fcs-repo-")); bin = mk("council-fcs-bin-"); home = mk("council-fcs-home-");
  symlinkSync(GIT, join(bin, "git"));
  execFileSync(GIT, ["init", "-q"], { cwd: repo });
  writeFileSync(join(repo, "a.ts"), "x\n");
});
afterEach(() => { for (const d of [repo, bin, home]) rmSync(d, { recursive: true, force: true }); });

describe("--file under pnpm --dir", () => {
  it("the council script runs in the invoking directory (INIT_CWD), not the council repo", async () => {
    const script: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.council;
    symlinkSync(process.execPath, join(bin, "node"));
    const sh = `${launcherScript(script)} review q --file a.ts --preview`;
    const r = await runChild({
      entry: { sh }, cwd: ROOT,
      env: { INIT_CWD: repo, PNPM_SCRIPT_SRC_DIR: ROOT, PATH: `${join(ROOT, "node_modules/.bin")}:${bin}:/usr/bin:/bin`, COUNCIL_HOME: home },
    });
    expect(r.stdout).toContain('"a.ts"');
  });

  it("a direct run ignores an inherited INIT_CWD that points elsewhere", async () => {
    const other = realpathSync(mk("council-fcs-other-"));
    try {
      const r = await runChild({
        entry: ENTRIES.test, args: ["review", "q", "--file", "a.ts", "--preview"], cwd: repo,
        env: { INIT_CWD: other, PATH: bin, COUNCIL_HOME: home },
      });
      expect(r.stdout).toContain('"a.ts"');
    } finally { rmSync(other, { recursive: true, force: true }); }
  });
});
