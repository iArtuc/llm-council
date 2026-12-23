import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockMember } from "@council/engine";
import { parseArgs } from "../src/args.js";
import { runCommand, RunDeps } from "../src/run.js";
import { ENTRIES, runChild } from "./helpers/cli-child.js";
import { createHarness } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const SECTIONS = "## Verdict\nShip with care.\n\n## Points of contention\nNone.\n\n## Dissent\nNone.";
const FINDINGS = '\n\n```json\n{"findings":[{"path":"src/a.ts","line":2,"side":"new","severity":"major","title":"eval use","evidence":"eval(x)","impact":"code injection"}]}\n```';

let repo: string, bin: string, home: string;
let savedPath: string | undefined, savedHome: string | undefined;
const git = (...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "council-prs-repo-"));
  bin = mkdtempSync(join(tmpdir(), "council-prs-bin-"));
  home = mkdtempSync(join(tmpdir(), "council-prs-home-"));
  symlinkSync(GIT, join(bin, "git"));
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/a.ts"), "keep\nend\n");
  git("add", ".");
  git("commit", "-qm", "i");
  writeFileSync(join(repo, "src/a.ts"), "keep\nconst risky = eval(x);\nend\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  for (const d of [repo, bin, home]) rmSync(d, { recursive: true, force: true });
});

describe("saved PR Markdown through the shipped entry", () => {
  it("`log <runId> --format pr` prints what main() prints in-process", async () => {
    let out = "";
    const deps: RunDeps = {
      roster: (ids) => ids.map((id) => mockMember({ id, respond: (p) => (p.includes('"findings"') || p.includes("chairman") ? SECTIONS + FINDINGS : `answer from ${id}`) })),
      doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
      cwd: repo, out: (s) => { out += s + "\n"; }, err: () => {},
    };
    const args = ["review", "--diff", "--format", "pr", "--members", "claude,codex", "--rounds", "0"];
    expect(await runCommand(parseArgs(args), deps)).toBe(0);
    const runId = readdirSync(join(home, "runs")).find((f) => f.endsWith(".json"))!.replace(/\.json$/, "");

    const inProcess = createHarness();
    try {
      const want = await inProcess.run(["log", runId, "--format", "pr"], { env: { COUNCIL_HOME: home } });
      expect(want.code).toBe(0);
      const child = await runChild({ entry: ENTRIES.shipped, args: ["log", runId, "--format", "pr"], env: { COUNCIL_HOME: home, HOME: home } });
      expect(child.code).toBe(0);
      expect(child.stdout).toBe(want.stdout);
      expect(child.stdout.replace(/\n$/, "")).toBe(out.replace(/\n$/, ""));
    } finally { inProcess.cleanup(); }
  });
});
