import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunRecord, listRuns, mockMember, saveRun, loadRun, Profile } from "@council/engine";
import { parseArgs } from "../src/args.js";
import { followCommand, runCommand, RunDeps } from "../src/run.js";
import { captureDiff } from "../src/git-diff.js";
import { withProfile } from "../src/profile-args.js";
import { stubStdin } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
let home: string, bin: string, A: string, B: string, C: string;
let savedPath: string | undefined, savedHome: string | undefined;
const mk = (p: string) => mkdtempSync(join(tmpdir(), p));

let restoreStdin: () => void;
beforeEach(() => {
  restoreStdin = stubStdin();
  home = mk("council-follow-home-"); bin = mk("council-follow-bin-");
  A = mk("council-follow-A-"); B = mk("council-follow-B-"); C = mk("council-follow-C-");
  symlinkSync(GIT, join(bin, "git"));
  for (const d of [A, B]) execFileSync(GIT, ["init", "-q"], { cwd: d });
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  for (const d of [home, bin, A, B, C]) rmSync(d, { recursive: true, force: true });
});

function harness(cwd: string) {
  const log: string[] = [];
  let e = "";
  const rosters: string[][] = [];
  const deps: RunDeps = {
    roster: (ids) => {
      rosters.push(ids);
      return ids.map((id) => mockMember({ id, respond: (p) => (p.includes("council chairman") ? `VERDICT by ${id}` : `answer from ${id}`) }));
    },
    doctor: async (ids) => { log.push(`doctor:${ids.join(",")}`); return ids.map((memberId) => ({ memberId, ok: true })); },
    cwd,
    out: () => {},
    err: (s) => { e += s + "\n"; log.push(`err:${s}`); },
  };
  return { deps, log, rosters, err: () => e };
}
const savedId = (err: string) => /saved: .*\/([^/]+)\.json/.exec(err)![1];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function seed(runId: string, over: { workspace?: string; members?: string[]; timestamp?: string; question?: string } = {}) {
  await saveRun(buildRunRecord(
    { runId, question: over.question ?? "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [] },
    { timestamp: over.timestamp ?? "2026-12-01T00:00:00.000Z", mode: "ask", effort: "low", members: over.members ?? ["claude", "codex"], ...(over.workspace ? { workspace: over.workspace } : {}) },
  ));
}
const follow = (cwd: string, argv: string[], profile: Profile | null = null, h = harness(cwd)) =>
  followCommand(parseArgs(argv), h.deps, argv, profile).then((code) => ({ code, h }));

describe("council follow", () => {
  it("See it run: follows the run from this workspace, announced before the probe", async () => {
    const run = async (cwd: string) => {
      const h = harness(cwd);
      expect(await runCommand(parseArgs(["q " + cwd.slice(-6), "--members", "codex,gemini", "--rounds", "0"]), h.deps)).toBe(0);
      return savedId(h.err());
    };
    const idA = await run(A);
    await sleep(10);
    const idB = await run(B);

    const fromA = await follow(A, ["follow", "more?"]);
    expect(fromA.code).toBe(0);
    expect(fromA.h.err()).toContain(`following ${idA} (ask,`);
    const log = fromA.h.log;
    expect(log.findIndex((l) => l.startsWith(`err:following ${idA}`))).toBeLessThan(log.findIndex((l) => l.startsWith("doctor:")));

    const fromB = await follow(B, ["follow", "more?"]);
    expect(fromB.h.err()).toContain(`following ${idB}`);

    const fromC = await follow(C, ["follow", "more?"]);
    expect(fromC.code).toBe(2);
    expect(fromC.h.err()).toContain("no saved run in this workspace; pass --run <id> (see council log)");
    expect(fromC.h.log.some((l) => l.startsWith("doctor:"))).toBe(false);

    const byId = await follow(A, ["follow", "more?", "--run", idB]);
    expect(byId.code).toBe(0);
    expect(byId.h.err()).toContain(`following ${idB}`);

    const summary = (await listRuns()).find((r) => r.parentRunId === idA)!;
    const rec = (await loadRun(summary.runId))!;
    expect(rec.workspace).toBe(realpathSync(A));
    expect(rec.parentRunId).toBe(idA);
  });

  it("never picks a newer legacy record without workspace", async () => {
    await seed("mine", { workspace: realpathSync(A) });
    await seed("legacy", { timestamp: "2099-01-01T00:00:00.000Z" });
    expect((await follow(A, ["follow", "q"])).h.err()).toContain("following mine");
  });

  it("uses the parent's members unless --members or an explicit profile chose them", async () => {
    await seed("p", { workspace: realpathSync(A), members: ["codex", "gemini"] });
    const base = await follow(A, ["follow", "q", "--no-save"]);
    expect(base.h.rosters[0]).toEqual(["codex", "gemini"]);
    expect(base.h.log).toContain("doctor:codex,gemini");

    expect((await follow(A, ["follow", "q", "--members", "claude", "--no-save"])).h.rosters[0]).toEqual(["claude"]);

    const prof: Profile = { name: "x", savedAt: "t", members: ["claude"] };
    // default profile: merged into args, but args.profile is unset, so the parent's members win
    const argv = ["follow", "q", "--no-save"];
    const h1 = harness(A);
    await followCommand(withProfile(argv, parseArgs(argv), prof), h1.deps, argv, prof);
    expect(h1.rosters[0]).toEqual(["codex", "gemini"]);
    // explicit --profile: the profile's members win
    const argv2 = ["follow", "q", "--profile", "x", "--no-save"];
    const h2 = harness(A);
    await followCommand(withProfile(argv2, parseArgs(argv2), prof), h2.deps, argv2, prof);
    expect(h2.rosters[0]).toEqual(["claude"]);
  });

  it("records the workspace resolved before the run, even if the checkout goes away mid-run", async () => {
    const dir = join(A, "gone"); mkdirSync(dir);
    const ws = realpathSync(A);
    const h = harness(dir);
    const roster = h.deps.roster;
    h.deps.roster = (ids, effort) => { rmSync(dir, { recursive: true, force: true }); return roster(ids, effort); };
    expect(await runCommand(parseArgs(["q", "--members", "codex,gemini", "--rounds", "0"]), h.deps)).toBe(0);
    expect((await loadRun(savedId(h.err())))!.workspace).toBe(ws);
  });

  it("drops parent members that are gone, and exits 2 when none are left", async () => {
    await seed("p", { workspace: realpathSync(A), members: ["gone", "codex"] });
    const r = await follow(A, ["follow", "q", "--no-save"]);
    expect(r.h.err()).toContain("note: gone is no longer a council member; left out");
    expect(r.h.rosters[0]).toEqual(["codex"]);

    await seed("p2", { workspace: realpathSync(A), members: ["gone"], timestamp: "2026-12-02T00:00:00.000Z" });
    const none = await follow(A, ["follow", "q", "--no-save"]);
    expect(none.code).toBe(2);
    expect(none.h.err()).toContain("none of the parent's members are available; pass --members");
    expect(none.h.log.some((l) => l.startsWith("doctor:"))).toBe(false);
  });
});

describe("follow reuses the original bytes of an addition", () => {
  it("an edit to the untracked file after the review does not reach the follow-up", async () => {
    const root = realpathSync(A);
    const git = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: root, encoding: "utf8" });
    writeFileSync(join(root, "base.ts"), "b\n"); git("add", "."); git("commit", "-qm", "base");
    mkdirSync(join(root, "src")); writeFileSync(join(root, "src/new.ts"), "const original = 1;\n");
    const cap = captureDiff({ selector: "worktree", paths: ["src/new.ts"], includeUntracked: true }, root, { strict: true, workspace: root });
    await saveRun(buildRunRecord(
      { runId: "20261201-000000-aaaa", question: "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [] },
      { timestamp: "2026-12-01T00:00:00.000Z", mode: "review", effort: "low", members: ["claude", "codex"], artifact: cap.artifact, artifactSource: cap.source, workspace: root },
    ));
    writeFileSync(join(root, "src/new.ts"), "const EDITED = 2;\n");
    const prompts: string[] = [];
    const h = harness(root);
    h.deps.roster = (ids) => ids.map((id) => mockMember({ id, respond: (p) => { prompts.push(p); return p.includes("council chairman") ? "VERDICT" : "answer"; } }));
    const argv = ["follow", "next?"];
    expect(await followCommand(parseArgs(argv), h.deps, argv, null)).toBe(0);
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.some((p) => p.includes("const original = 1;"))).toBe(true);
    expect(prompts.some((p) => p.includes("EDITED"))).toBe(false);
  });
});
