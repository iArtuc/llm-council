import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunRecord, composeEvidenceArtifact, loadRun, MemberError, mockMember, saveProfile, saveRun, type RunRecord, type Transcript } from "@council/engine";
import { main } from "../src/main.js";
import type { RunDeps } from "../src/run.js";
import { stubStdin } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let repo: string, other: string, bin: string, home: string, phome: string;
let savedPath: string | undefined, savedHome: string | undefined;
const git = (cwd: string, ...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" }).trim();
const runsDir = () => join(home, "runs");
const runIds = () => { try { return readdirSync(runsDir()).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort(); } catch { return []; } };
const w = (p: string, c: string | Buffer) => writeFileSync(join(repo, p), c);

let restoreStdin: () => void;
beforeEach(() => {
  restoreStdin = stubStdin();
  vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434");
  repo = mk("council-fe-repo-"); other = mk("council-fe-other-"); bin = mk("council-fe-bin-"); home = mk("council-fe-home-"); phome = mk("council-fe-ph-");
  symlinkSync(GIT, join(bin, "git"));
  for (const d of [repo, other]) git(d, "init", "-q", "-b", "main");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  vi.unstubAllEnvs();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  for (const d of [repo, other, bin, home, phome]) rmSync(d, { recursive: true, force: true });
});

const section = (disp: string, status: string, ids = "R1") =>
  `## Verdict\n${disp}: because of the drill.\n\n## Deciding constraint\nrollback under 10 minutes\n\n## Evidence that would change it\na timed staging drill\n\n## Points of contention\nnone\n\n## Dissent\nNone.\n\n## Evidence assessment\nStatus: ${status}\nReports: ${ids}\nRationale: compared the bar with the drill.`;
const HOLD = section("Hold", "unclear").split("\n\n## Evidence assessment")[0];
/** The chair answers from the report text it sees. */
const respond = (opts: { chair?: (p: string) => string; chairThrows?: boolean } = {}) => (p: string, id: string): string => {
  if (p.includes("You are the chairman")) {
    if (opts.chairThrows) throw new MemberError(id, "exit", "chair boom");
    if (opts.chair) return opts.chair(p);
    if (!p.includes("FRESH EVIDENCE REPORTS")) return HOLD;
    if (p.includes("took 7 minutes")) return section("Recommend", "satisfied");
    if (p.includes("took 14 minutes")) return section("Hold", "not_satisfied");
    return section("Hold", "unclear");
  }
  if (p.includes('"ranking"')) {
    const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
    return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
  }
  return `opening by ${id}`;
};

interface H { deps: RunDeps; out: () => string; err: () => string; c: { doctor: number; roster: number; verify: number; lroster: number }; asks: string[] }
function harness(r = respond(), cwd = repo): H {
  let o = "", e = "";
  const asks: string[] = [];
  const c = { doctor: 0, roster: 0, verify: 0, lroster: 0 };
  const make = (id: string) => mockMember({ id, respond: (p) => { asks.push(p); return r(p, id); } });
  const deps: RunDeps = {
    roster: (ids) => { c.roster++; return ids.map(make); },
    doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
    localOllama: { verify: async () => { c.verify++; }, roster: (ids) => { c.lroster++; return ids.map(make); } },
    cwd, policyHome: phome, out: (s) => { o += s + "\n"; }, err: (s) => { e += s + "\n"; },
  };
  return { deps, out: () => o, err: () => e, c, asks };
}
const go = (h: H, ...argv: string[]) => main(argv, h.deps, false) as Promise<number>;
const newest = (before: string[]) => runIds().filter((id) => !before.includes(id)).pop()!;

/** The parent: a real decide run that ends in a structured Hold. */
async function seedHold(): Promise<string> {
  const h = harness();
  expect(await go(h, "decide", "ship v2?", "--members", "claude,codex,gemini", "--rounds", "0")).toBe(0);
  return runIds().at(-1)!;
}
async function seedRecord(runId: string, t: Partial<Transcript>, over: Partial<RunRecord> = {}, workspace = repo): Promise<string> {
  const transcript: Transcript = { runId, question: "ship v2?", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [], outcome: "council_verdict", ...t };
  await saveRun({ ...buildRunRecord(transcript, { timestamp: "2026-12-01T00:00:00.000Z", mode: "decide", effort: "high", members: ["claude", "codex", "gemini"], workspace }), ...over });
  return runId;
}
const FOLLOW = ["--members", "claude,codex,gemini", "--rounds", "0"];

describe("council follow --run <id> --file", () => {
  it("See it run: a drill under the bar is satisfied and recommends", async () => {
    const id = await seedHold();
    const parentBytes = readFileSync(join(runsDir(), `${id}.json`));
    w("drill.txt", "rollback took 7 minutes");
    const before = runIds();
    const h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", ...FOLLOW)).toBe(0);
    expect(h.out()).toContain("Evidence assessment: satisfied (R1)");
    expect(h.out()).toContain("Updated disposition: Recommend");
    const child = (await loadRun(newest(before)))!;
    expect(child.parentRunId).toBe(id);
    expect(child.mode).toBe("decide");
    expect(child.question).toBe("ship v2?");
    expect(child.transcript.evidenceAssessment).toMatchObject({ ok: true, status: "satisfied" });
    expect(readFileSync(join(runsDir(), `${id}.json`)).equals(parentBytes)).toBe(true);
  });

  it("a miss holds, and unmeasured evidence is unclear and holds", async () => {
    const id = await seedHold();
    w("miss.txt", "rollback took 14 minutes"); w("none.txt", "rollback not measured");
    let h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "miss.txt", ...FOLLOW)).toBe(0);
    expect(h.out()).toContain("Evidence assessment: not_satisfied (R1)");
    expect(h.out()).toContain("Updated disposition: Hold");
    h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "none.txt", ...FOLLOW)).toBe(0);
    expect(h.out()).toContain("Evidence assessment: unclear (R1)");
    expect(h.out()).toContain("Updated disposition: Hold");
  });

  it("keeps report order and the exact framed bytes, steering separate", async () => {
    const id = await seedHold();
    const parent = (await loadRun(id))!;
    w("a.txt", "rollback took 7 minutes"); w("b.txt", "é✓ measured in staging");
    const before = runIds();
    expect(await go(harness(), "follow", "--run", id, "--file", "a.txt", "--context-file", "b.txt", "does it meet the bar?", ...FOLLOW)).toBe(0);
    const child = (await loadRun(newest(before)))!;
    const src = child.artifactSource as any;
    expect(src.reports.map((r: any) => [r.id, r.path])).toEqual([["R1", "a.txt"], ["R2", "b.txt"]]);
    expect(src.reports[1].bytes).not.toBe(src.reports[1].chars);
    expect(src.steering).toBe("does it meet the bar?");
    const frames = `=== REPORT R1 FILE "a.txt" (23 bytes, 23 chars) ===\nrollback took 7 minutes\n=== REPORT R2 FILE "b.txt" (${Buffer.byteLength("é✓ measured in staging")} bytes, 22 chars) ===\né✓ measured in staging\n`;
    const composed = composeEvidenceArtifact(parent, frames);
    expect(composed.ok && composed.artifact).toBe(child.artifact);
    expect(child.artifact!.indexOf("=== REPORT R1")).toBeLessThan(child.artifact!.indexOf("=== REPORT R2"));
  });

  it("refuses an oversize report and every containment failure before any member is touched", async () => {
    const id = await seedHold();
    w("big.txt", "x".repeat(30000)); w("ok.txt", "fine");
    symlinkSync(join(repo, "ok.txt"), join(repo, "link.txt"));
    writeFileSync(join(other, "outside.txt"), "x"); w("bad.txt", Buffer.from([0xff, 0xfe, 0x41]));
    const before = runIds();
    for (const argv of [
      ["--file", "big.txt"], ["--file", "link.txt"], ["--file", join(other, "outside.txt")], ["--file", "bad.txt"],
      ["--file", "ok.txt", "--context-file", "ok.txt"], ["--file", "missing.txt"],
    ]) {
      const h = harness();
      expect(await go(h, "follow", "--run", id, ...argv, ...FOLLOW), argv.join(" ")).toBe(2);
      expect(h.err(), argv.join(" ")).toMatch(/--file "|limit/);
      expect(h.c.doctor + h.c.roster).toBe(0);
      expect(h.asks).toEqual([]);
    }
    expect(runIds()).toEqual(before);
  });

  it("refuses an ineligible parent before opening any file", async () => {
    const hold = (await seedRecord("p-rec", { verdict: "Recommend: ship", verdictSections: { verdict: "Recommend: ship", disposition: "recommend", decidingConstraint: "c", evidenceThatWouldChangeIt: "e" } }));
    const legacy = await seedRecord("p-legacy", { verdictSections: { verdict: "Hold: wait", decidingConstraint: "c", evidenceThatWouldChangeIt: "e" } });
    const single = await seedRecord("p-single", { verdict: null, outcome: "single_member_answer", singleMemberAnswer: { memberId: "claude", text: "x" } });
    const rechk = await seedRecord("p-recheck", {}, { kind: "recheck", parentRunId: legacy, recheck: { baseSha: "a", headSha: null, rows: [] } as any });
    for (const id of [hold, legacy, single, rechk]) {
      const h = harness();
      expect(await go(h, "follow", "--run", id, "--file", "does-not-exist.txt", ...FOLLOW), id).toBe(2);
      expect(h.err()).not.toContain("does-not-exist");
      expect(h.err()).toContain(id);
      expect(h.c.doctor).toBe(0);
    }
  });

  it("refuses a parent from a policy workspace before opening the report", async () => {
    await go(harness(respond(), other), "workspace", "policy", "--local-only");
    const id = await seedRecord("p-foreign", { verdictSections: { verdict: "Hold: wait", disposition: "hold", decidingConstraint: "c", evidenceThatWouldChangeIt: "e" } }, {}, other);
    const h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "nowhere.txt", ...FOLLOW)).toBe(2);
    expect(h.err()).toContain("Workspace policy: follow p-foreign from its own workspace");
    expect(h.err()).not.toContain("nowhere");
    expect(h.c.doctor).toBe(0);
  });

  it("--no-save and a local-only workspace save no child", async () => {
    const id = await seedHold();
    w("drill.txt", "rollback took 7 minutes");
    const before = runIds();
    expect(await go(harness(), "follow", "--run", id, "--file", "drill.txt", "--no-save", ...FOLLOW)).toBe(0);
    expect(runIds()).toEqual(before);
    expect(await go(harness(), "workspace", "policy", "--local-only", "--no-save")).toBe(0);
    const h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", "--members", "local-qwen,local-deepseek", "--rounds", "0")).toBe(0);
    expect(h.c.lroster).toBe(1);
    expect(h.c.roster).toBe(0);
    expect(h.out()).toContain("Evidence assessment: satisfied");
    expect(runIds()).toEqual(before);
  });

  it("a chair reply whose assessment contradicts its disposition exits 1 with the raw disposition", async () => {
    const id = await seedHold();
    w("drill.txt", "rollback not measured");
    const bad = respond({ chair: (p) => (p.includes("FRESH EVIDENCE REPORTS") ? section("Recommend", "unclear") : HOLD) });
    let h = harness(bad);
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", ...FOLLOW)).toBe(1);
    expect(h.out()).toContain("no assessment");
    expect(h.out()).toContain("chair disposition: recommend");
    h = harness(bad);
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", "--json", ...FOLLOW)).toBe(1);
    expect(JSON.parse(h.out()).evidenceAssessment.ok).toBe(false);
  });

  it("one usable member or a chair that always fails exits 3 with no assessment", async () => {
    const id = await seedHold();
    w("drill.txt", "rollback took 7 minutes");
    let before = runIds();
    let h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", "--members", "claude", "--rounds", "0")).toBe(3);
    expect(h.out()).toContain("no assessment (only one member answered");
    expect(h.out()).not.toContain("chair disposition");
    expect(readFileSync(join(runsDir(), `${newest(before)}.md`), "utf8")).toContain("## Evidence assessment\nno assessment (only one member answered");
    h = harness(respond({ chairThrows: true }));
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", "--json", ...FOLLOW)).toBe(3);
    expect(JSON.parse(h.out()).evidenceAssessment).toEqual({ ok: false, reason: "every chairman attempt failed" });
    before = runIds();
    h = harness(respond({ chairThrows: true }));
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", ...FOLLOW)).toBe(3);
    expect(h.out()).toContain("no assessment (every chairman attempt failed)");
    expect(JSON.parse(readFileSync(join(runsDir(), `${newest(before)}.json`), "utf8")).transcript.evidenceAssessment.ok).toBe(false);
  });

  it("--json is one document carrying the assessment", async () => {
    const id = await seedHold();
    w("drill.txt", "rollback took 7 minutes");
    const h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", "--json", ...FOLLOW)).toBe(0);
    expect(JSON.parse(h.out()).evidenceAssessment).toMatchObject({ ok: true, status: "satisfied", reports: ["R1"] });
  });

  it("refuses a non-decide mode, a non-decide profile, and runs with a decide profile", async () => {
    const id = await seedHold();
    w("drill.txt", "rollback took 7 minutes");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try { await expect(go(harness(), "follow", "--run", id, "--file", "drill.txt", "--mode", "ask", ...FOLLOW)).rejects.toThrow("exit 2"); }
    finally { exit.mockRestore(); errSpy.mockRestore(); }
    await saveProfile({ name: "rev", savedAt: "2026-12-01T00:00:00.000Z", mode: "review" } as any);
    await saveProfile({ name: "dec", savedAt: "2026-12-01T00:00:00.000Z", mode: "decide" } as any);
    const h = harness();
    expect(await go(h, "follow", "--run", id, "--file", "drill.txt", "--profile", "rev", ...FOLLOW)).toBe(2);
    expect(h.c.doctor).toBe(0);
    expect(await go(harness(), "follow", "--run", id, "--file", "drill.txt", "--profile", "dec", ...FOLLOW)).toBe(0);
  });

  it("chains: a child that holds again takes more evidence; plain follow still works and discloses a clipped snapshot", async () => {
    const id = await seedHold();
    w("none.txt", "rollback not measured"); w("more.txt", "rollback took 7 minutes");
    let before = runIds();
    expect(await go(harness(), "follow", "--run", id, "--file", "none.txt", ...FOLLOW)).toBe(0);
    const child = newest(before);
    before = runIds();
    expect(await go(harness(), "follow", "--run", child, "--file", "more.txt", ...FOLLOW)).toBe(0);
    expect((await loadRun(newest(before)))!.parentRunId).toBe(child);

    w("long.txt", "rollback not measured " + "y".repeat(23358));
    before = runIds();
    expect(await go(harness(), "follow", "--run", id, "--file", "long.txt", ...FOLLOW)).toBe(0);
    const big = newest(before);
    const h = harness();
    expect(await go(h, "follow", "next?", "--run", big, ...FOLLOW)).toBe(0);
    expect(h.err()).toContain("note: the saved file snapshot of");
    // Evidence form reports what it actually sent, never plain follow's clip note.
    w("e2.txt", "rollback took 9 minutes");
    const h2 = harness();
    expect(await go(h2, "follow", "--run", big, "--file", "e2.txt", ...FOLLOW)).toBe(0);
    expect(h2.err()).not.toContain("clipped to fit");
    expect(h2.err()).toContain("note: the saved snapshot of");
  });

  it("saves the assessment in the .md and log prints it", async () => {
    const id = await seedHold();
    w("drill.txt", "rollback took 7 minutes");
    const before = runIds();
    expect(await go(harness(), "follow", "--run", id, "--file", "drill.txt", ...FOLLOW)).toBe(0);
    const child = newest(before);
    const md = readFileSync(join(runsDir(), `${child}.md`), "utf8");
    expect(md).toContain("## Evidence assessment");
    expect(md).toContain('- report R1: "drill.txt"');
    const h = harness();
    expect(await go(h, "log", child)).toBe(0);
    expect(h.out()).toContain("## Evidence assessment");
  });
});
