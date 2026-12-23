import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRunRecord, CouncilMember, loadRun, makeRunId, MemberError, mockMember, parseUnifiedDiff, policyDir, RunRecord, saveRun,
  validateFindings, writePolicy,
} from "@council/engine";
import { main } from "../src/main.js";
import { parseArgs } from "../src/args.js";
import { captureDiff } from "../src/git-diff.js";
import { logCommand, followCommand, RunDeps } from "../src/run.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let repo: string, bin: string, home: string, phome: string, other: string;
let savedPath: string | undefined, savedHome: string | undefined;
const git = (cwd: string, ...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();
const g = (...a: string[]) => git(repo, ...a);
const write = (f: string, c: string | Buffer) => writeFileSync(join(repo, f), c);
const runFiles = () => readdirSync(join(home, "runs")).filter((f) => f.endsWith(".json"));
const runCount = () => { try { return runFiles().length; } catch { return 0; } };

const PARENT_A = "keep\nrisky()\nrisky2()\nend\n";
const FIXED_A = "keep\nsafe()\nsafe2()\nend\n";

beforeEach(() => {
  vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434"); // a developer's remote OLLAMA_HOST must not leak into local-only routing
  repo = mk("council-rc-repo-"); bin = mk("council-rc-bin-"); home = mk("council-rc-home-"); phome = mk("council-rc-ph-"); other = mk("council-rc-other-");
  symlinkSync(GIT, join(bin, "git"));
  for (const d of [repo, other]) git(d, "init", "-q", "-b", "main");
  write("a.ts", "keep\nend\n"); write("b.ts", "b\n"); write("z.ts", "z\n");
  g("add", "."); g("commit", "-qm", "base");
  write("a.ts", PARENT_A); write("b.ts", "b\nbad()\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  vi.unstubAllEnvs();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE;
  for (const d of [repo, bin, home, phome, other]) rmSync(d, { recursive: true, force: true });
});

const RAW = [
  { path: "a.ts", line: 2, side: "new", severity: "major", title: "A1", evidence: "risky()", impact: "bad one" },
  { path: "a.ts", line: 3, side: "new", severity: "major", title: "A2", evidence: "risky2()", impact: "bad two" },
  { path: "b.ts", line: 2, side: "new", severity: "major", title: "B1", evidence: "bad()", impact: "bad three" },
];

/** A saved parent review of the current worktree (or an override), with validated findings. */
async function seedParent(over: { runId?: string; workspace?: string | null; findings?: unknown; selector?: "worktree" | "staged"; baseSha?: string; kind?: string } = {}): Promise<RunRecord> {
  const cap = captureDiff({ selector: over.selector ?? "worktree", paths: [] }, repo, { strict: true, workspace: repo });
  const findings = over.findings !== undefined ? (over.findings as RunRecord["transcript"]["findings"]) : validateFindings(RAW, parseUnifiedDiff(cap.artifact));
  const runId = over.runId ?? makeRunId();
  const rec = buildRunRecord(
    { runId, question: "review", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [], ...(findings ? { findings } : {}) },
    {
      timestamp: "2026-12-01T00:00:00.000Z", mode: "review", effort: "medium", members: ["claude", "codex"], artifact: cap.artifact,
      artifactSource: { ...cap.source, ...(over.baseSha ? { baseSha: over.baseSha } : {}) },
      ...(over.workspace === null ? {} : { workspace: over.workspace ?? repo }),
    },
  );
  await saveRun(rec);
  return rec;
}

interface H { deps: RunDeps; out: () => string; err: () => string; c: { doctor: number; roster: number; verify: number; lroster: number; readiness: number; asks: string[] } }
function harness(respond: (prompt: string) => string = () => "{}", opts: { member?: (id: string) => CouncilMember; cwd?: string; deadline?: number; notReady?: boolean } = {}): H {
  let o = "", e = "";
  const c = { doctor: 0, roster: 0, verify: 0, lroster: 0, readiness: 0, asks: [] as string[] };
  const make = (id: string) => opts.member?.(id) ?? mockMember({ id, respond: (p) => { c.asks.push(p); return respond(p); } });
  const deps: RunDeps = {
    roster: (ids) => { c.roster++; return ids.map(make); },
    doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
    readiness: async (ids) => { c.readiness++; return ids.map((memberId) => ({ memberId, tag: "qwen:1", private: false, endpoint: "http://127.0.0.1:11434", daemon: "reachable" as const, install: opts.notReady ? "missing" as const : "installed" as const, ready: !opts.notReady, ...(opts.notReady ? { reason: "not pulled" } : {}) })); },
    localOllama: { verify: async () => { c.verify++; }, roster: (ids) => { c.lroster++; return ids.map(make); } },
    cwd: opts.cwd ?? repo, policyHome: phome,
    ...(opts.deadline ? { recheckDeadlineMs: opts.deadline } : {}),
    out: (s) => { o += s + "\n"; }, err: (s) => { e += s + "\n"; },
  };
  return { deps, out: () => o, err: () => e, c };
}
const reply = (rows: Array<{ id: number; status: string; reason?: string; line?: number | null; quote?: string | null }>) =>
  JSON.stringify({ results: rows.map((r) => ({ reason: "because", line: null, quote: r.line ? (FIXED_A.split("\n")[r.line - 1] ?? "?") : null, ...r })) });
const recheck = (h: H, parent: string, spec: string, ...extra: string[]) => main(["review", "--recheck", parent, "--finding", spec, ...extra], h.deps, false) as Promise<number>;
const settled = (h: H) => ({ doctor: h.c.doctor, verify: h.c.verify, asks: h.c.asks.length });

describe("council review --recheck", () => {
  it("rechecks parents from worktree, staged and branch reviews against their own base", async () => {
    for (const mode of ["worktree", "staged", "base"] as const) {
      g("checkout", "-q", "--", "."); write("a.ts", PARENT_A); write("b.ts", "b\nbad()\n");
      let id: string;
      if (mode === "base") {
        g("checkout", "-qb", "feat"); g("commit", "-qam", "feat");
        const cap = captureDiff({ selector: "base", base: "main", paths: [] }, repo, { strict: true, workspace: repo });
        id = makeRunId();
        await saveRun(buildRunRecord(
          { runId: id, question: "r", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [], findings: validateFindings(RAW, parseUnifiedDiff(cap.artifact)) },
          { timestamp: "t", mode: "review", effort: "low", members: ["claude"], artifact: cap.artifact, artifactSource: cap.source, workspace: repo },
        ));
      } else {
        if (mode === "staged") g("add", "a.ts", "b.ts");
        id = (await seedParent({ selector: mode })).runId;
      }
      write("a.ts", FIXED_A);
      const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
      expect(await recheck(h, id, "1", "--no-save")).toBe(0);
      expect(h.c.asks).toHaveLength(1);
      expect(h.c.asks[0]).toContain("+2| safe()");
      expect(h.c.asks[0]).not.toContain("z.ts");
      if (mode === "base") { g("checkout", "-qf", "main"); g("branch", "-qD", "feat"); }
    }
  });

  const rewriteParent = (id: string, edit: (j: any) => void) => {
    const f = join(home, "runs", `${id}.json`);
    const j = JSON.parse(readFileSync(f, "utf8"));
    edit(j);
    writeFileSync(f, JSON.stringify(j));
  };

  it("rechecks a legacy parent whose range is gone but whose boundary is recoverable", async () => {
    const { runId } = await seedParent();
    rewriteParent(runId, (j) => { delete j.artifactSource.patchRange; });
    write("a.ts", FIXED_A);
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
    expect([0, 3]).toContain(await recheck(h, runId, "1", "--no-save"));
    expect(h.c.asks).toHaveLength(1);
  });

  it("refuses a parent whose review coverage is unknown, before any doctor, roster or ask", async () => {
    const { runId } = await seedParent();
    rewriteParent(runId, (j) => { delete j.artifactSource.patchRange; j.artifactSource.baseSha = "c".repeat(40); j.artifact = `Git diff (worktree, ddddddd..eeeeeee, 2 files, +3/-0)\n\n${j.artifact}`; });
    const before = runCount();
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
    expect(await recheck(h, runId, "1")).toBe(2);
    expect(h.err()).toContain("parent run's review coverage is unknown (saved patch boundaries are unavailable); recheck needs the reviewed patch");
    expect(settled(h)).toEqual({ doctor: 0, verify: 0, asks: 0 });
    expect(h.c.roster + h.c.lroster).toBe(0);
    expect(runCount()).toBe(before);
  });

  it("detects staged, unstaged and committed fixes", async () => {
    const { runId } = await seedParent();
    for (const how of ["unstaged", "staged", "committed"]) {
      write("a.ts", FIXED_A);
      if (how !== "unstaged") g("add", "a.ts");
      if (how === "committed") g("commit", "-qm", "fix");
      const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
      expect(await recheck(h, runId, "1", "--no-save"), how).toBe(0);
      expect(h.out()).toContain("#1 resolved a.ts");
    }
  });

  it("selects findings in saved order with one call, sending a shared hunk once", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    for (const [spec, n] of [["1,3", 2], ["3,1,3", 2], ["all", 3]] as const) {
      const h = harness((p) => reply([...p.matchAll(/### Finding #(\d)/g)].map((m) => ({ id: +m[1], status: "cant_tell" }))));
      expect(await recheck(h, runId, spec, "--no-save")).toBe(3);
      expect(h.c.asks).toHaveLength(1);
      expect([...h.out().matchAll(/^#(\d) /gm)].map((m) => +m[1])).toHaveLength(n);
      expect(h.out().indexOf("#1 ")).toBeLessThan(h.out().indexOf("#3 "));
      if (spec === "all") expect(h.c.asks[0].split("### H1 (a.ts)").length - 1).toBe(1);
    }
  });

  it("refuses an out-of-range id and oversize evidence with zero calls", async () => {
    const { runId } = await seedParent();
    let h = harness();
    expect(await recheck(h, runId, "4")).toBe(2);
    expect(h.err()).toContain("4");
    write("b.ts", `b\n${"x".repeat(25000)}\n`);
    h = harness();
    expect(await recheck(h, runId, "3")).toBe(2);
    expect(h.err()).toContain("select fewer findings");
    expect(settled(h)).toEqual({ doctor: 0, verify: 0, asks: 0 });
  });

  it("maps statuses to exit codes and grounds every definite status", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    const run = async (rows: Parameters<typeof reply>[0]) => {
      const h = harness(() => reply(rows));
      const code = await recheck(h, runId, "1,2", "--no-save");
      return { code, out: h.out() };
    };
    expect((await run([{ id: 1, status: "resolved", line: 2 }, { id: 2, status: "resolved", line: 3 }])).code).toBe(0);
    expect((await run([{ id: 1, status: "resolved", line: 2 }, { id: 2, status: "still_present", line: 3 }])).code).toBe(3);
    expect((await run([{ id: 1, status: "resolved", line: 2 }, { id: 2, status: "cant_tell" }])).code).toBe(3);
    const bad = await run([{ id: 1, status: "resolved", line: 99 }, { id: 2, status: "resolved", line: 3 }]); // not a line of this path's patch
    expect(bad.code).toBe(3);
    expect(bad.out).toContain("#1 cant_tell");
    expect((await run([{ id: 2, status: "resolved", line: 3 }])).out).toContain("#1 cant_tell a.ts — A1: no row in the reply");
    expect((await run([{ id: 1, status: "resolved", line: 1 }, { id: 2, status: "resolved", line: 3 }])).out).toContain("#1 resolved"); // a context line is citable
  });

  it("cites an old-side line as cant_tell", async () => {
    const { runId } = await seedParent();
    write("a.ts", "keep\nend\nextra\n"); // the current patch only adds `extra`: line 2 is `end`, but line 4 does not exist
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 4 }]));
    expect(await recheck(h, runId, "1", "--no-save")).toBe(3);
    expect(h.out()).toContain("#1 cant_tell");
  });

  it("does not accept an old-side number that collides with a new-side line", async () => {
    const { runId } = await seedParent();
    write("a.ts", "keep\nmid\nend\n"); // current patch removes risky() (old line 2) and keeps `mid`... as new line 2
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 2, quote: "risky()" }]));
    expect(await recheck(h, runId, "1", "--no-save")).toBe(3);
    expect(h.out()).toContain("#1 cant_tell");
  });

  it("fails (exit 1, nothing saved) on malformed JSON, duplicate ids, a timeout, and keeps the signal code on cancel", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    const before = runCount();
    for (const bad of ["not json", reply([{ id: 1, status: "cant_tell" }, { id: 1, status: "cant_tell" }])]) {
      const h = harness(() => bad);
      expect(await recheck(h, runId, "1")).toBe(1);
      expect(h.c.asks).toHaveLength(1); // no retry
    }
    // The CLI shows the start of a reply it could not read, so a model's format change can be diagnosed.
    const odd = harness(() => "Thinking...\n{ not json" + "x".repeat(5000));
    expect(await recheck(odd, runId, "1")).toBe(1);
    expect(odd.err()).toContain("recheck failed: reply is not valid JSON");
    expect(odd.err()).toContain("Thinking...\n{ not json");
    expect(odd.err().length).toBeLessThan(2500);
    const hang = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(_p, signal) { await new Promise<void>((_, rej) => signal.addEventListener("abort", () => rej(new MemberError(id, "cancelled", "aborted")))); yield ""; },
    });
    const t = harness(undefined, { member: hang, deadline: 80 });
    expect(await recheck(t, runId, "1")).toBe(1);
    const cancelled = harness(undefined, {
      member: (id) => ({ id, name: id, async *ask(): AsyncIterable<string> { process.emit("SIGINT", "SIGINT"); throw new MemberError(id, "cancelled", "aborted"); } }),
    });
    const code = await recheck(cancelled, runId, "1");
    expect(code).toBe(130);
    process.exitCode = undefined;
    expect(runCount()).toBe(before);
  });

  it("a finding fixed by restoring the original file is judged on the restored code", async () => {
    const { runId } = await seedParent();
    g("checkout", "-q", "--", "a.ts");
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 1, quote: "keep" }]));
    expect(await recheck(h, runId, "1", "--no-save")).toBe(0);
    expect(h.c.asks).toHaveLength(1);
    expect(h.out()).toContain("#1 resolved a.ts");
  });

  it("settles missing evidence as cant_tell, never resolved, and makes no call when all rows are settled", async () => {
    const { runId } = await seedParent();
    const cases: Array<[string, () => void, string]> = [
      ["delete", () => { rmSync(join(repo, "a.ts")); }, "path removed or moved"],
      ["move", () => { g("mv", "a.ts", "moved.ts"); }, "path removed or moved"],
      ["binary", () => { write("a.ts", Buffer.from([0, 1, 2, 0, 255])); }, "binary change; cannot check"],
      ["untracked", () => { g("rm", "-q", "--cached", "a.ts"); write("a.ts", PARENT_A + "more\n"); }, "path is untracked; git cannot diff it"],
    ];
    for (const [name, mutate, reason] of cases) {
      g("checkout", "-q", "--", "."); g("reset", "-q"); write("a.ts", PARENT_A);
      try { rmSync(join(repo, "moved.ts")); } catch { /* absent */ }
      write("a.ts", PARENT_A);
      mutate();
      const h = harness();
      expect(await recheck(h, runId, "1,2", "--no-save"), name).toBe(3);
      expect(h.out()).toContain(reason);
      expect(h.out()).not.toContain("resolved");
      expect(h.c.asks, name).toHaveLength(0);
      expect(h.c.doctor, name).toBe(0);
    }
  });

  it("exits 2 for a missing base and for absent or empty findings", async () => {
    const missing = await seedParent({ baseSha: "1".repeat(40) });
    expect(await recheck(harness(), missing.runId, "1")).toBe(2);
    const none = await seedParent({ findings: null });
    const empty = await seedParent({ findings: { items: [], dropped: [] } });
    for (const id of [none.runId, empty.runId]) {
      const h = harness();
      expect(await recheck(h, id, "1")).toBe(2);
      expect(h.err()).toContain("no usable findings");
    }
  });

  it("refuses before dispatch: sibling parent, no workspace, corrupt policy, redirected git env, unresolved workspace", async () => {
    const sibling = await seedParent({ workspace: other });
    const noWs = await seedParent({ workspace: null });
    const ok = await seedParent();
    for (const id of [sibling.runId, noWs.runId]) {
      const h = harness();
      expect(await recheck(h, id, "1")).toBe(2);
      expect(settled(h)).toEqual({ doctor: 0, verify: 0, asks: 0 });
    }
    // GIT_DIR/GIT_WORK_TREE at the sibling is ignored: the workspace is still this repo, so the sibling's parent is refused.
    process.env.GIT_DIR = join(other, ".git"); process.env.GIT_WORK_TREE = other;
    let h = harness();
    expect(await recheck(h, sibling.runId, "1")).toBe(2);
    expect(h.err()).toContain("another workspace");
    delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE;
    process.env.PATH = "/nonexistent"; // git cannot run: the workspace is unresolved
    h = harness();
    expect(await recheck(h, ok.runId, "1")).toBe(2);
    expect(settled(h)).toEqual({ doctor: 0, verify: 0, asks: 0 });
    process.env.PATH = bin;
    await writePolicy(phome, repo, { localOnly: false, noSave: true });
    for (const f of readdirSync(policyDir(phome))) writeFileSync(join(policyDir(phome), f), "garbage");
    h = harness();
    expect(await recheck(h, ok.runId, "1")).toBe(2);
    expect(settled(h)).toEqual({ doctor: 0, verify: 0, asks: 0 });
  });

  it("local-only routes through the loopback adapter only; a hosted --members choice exits 2", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    await writePolicy(phome, repo, { localOnly: true, noSave: false });
    let h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
    expect(await recheck(h, runId, "1", "--no-save")).toBe(0);
    expect(h.c).toMatchObject({ doctor: 0, roster: 0, verify: 1, lroster: 1 });
    expect(h.err()).toContain("local Ollama at 127.0.0.1:11434");
    h = harness();
    expect(await recheck(h, runId, "1", "--members", "claude")).toBe(2);
    expect(h.c.asks).toHaveLength(0);
  });

  it("a not-ready local member fails before any ask", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    const before = runCount();
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]), { notReady: true });
    expect(await recheck(h, runId, "1", "--members", "local-qwen")).toBe(1);
    expect(h.c.asks).toHaveLength(0);
    expect(h.err()).toContain("local-qwen qwen:1 missing: not pulled");
    expect(runCount()).toBe(before);
  });

  it("a ready local member gets one call", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
    expect(await recheck(h, runId, "1", "--members", "local-qwen", "--no-save")).toBe(0);
    expect(h.c.asks).toHaveLength(1);
    expect(h.c).toMatchObject({ readiness: 1, doctor: 0 });
  });

  it("writes nothing under a noSave policy or --no-save, and a preview makes no probe, call or write", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    const before = runCount();
    let h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
    expect(await recheck(h, runId, "1", "--no-save")).toBe(0);
    await writePolicy(phome, repo, { localOnly: false, noSave: true });
    h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }]));
    expect(await recheck(h, runId, "1")).toBe(0); // the saved parent is still eligible
    expect(runCount()).toBe(before);
    h = harness();
    expect(await recheck(h, runId, "all", "--preview")).toBe(0);
    expect(h.c).toMatchObject({ doctor: 0, roster: 0, verify: 0, lroster: 0, readiness: 0 });
    expect(h.c.asks).toHaveLength(0);
    expect(runCount()).toBe(before);
  });

  it("--json prints one document whose rows match the text rows", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A);
    const r = () => reply([{ id: 1, status: "resolved", line: 2 }, { id: 2, status: "still_present", line: 3 }]);
    const j = harness(r);
    expect(await recheck(j, runId, "1,2", "--json", "--no-save")).toBe(3);
    const doc = JSON.parse(j.out());
    expect(doc.rows.map((x: { id: number; status: string }) => `${x.id}:${x.status}`)).toEqual(["1:resolved", "2:still_present"]);
    expect(doc).toHaveProperty("diagnostics");
    expect(doc).toHaveProperty("usage");
    const t = harness(r);
    await recheck(t, runId, "1,2", "--no-save");
    for (const row of doc.rows) expect(t.out()).toContain(`#${row.id} ${row.status} ${row.path}`);
  });

  it("saves a child record; the parent stays byte-identical; log and follow treat it as a recheck", async () => {
    const parent = await seedParent();
    write("a.ts", FIXED_A);
    const pj = readFileSync(join(home, "runs", `${parent.runId}.json`)), pm = readFileSync(join(home, "runs", `${parent.runId}.md`));
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }, { id: 2, status: "still_present", line: 3 }]));
    expect(await recheck(h, parent.runId, "1,2")).toBe(3);
    expect(readFileSync(join(home, "runs", `${parent.runId}.json`)).equals(pj)).toBe(true);
    expect(readFileSync(join(home, "runs", `${parent.runId}.md`)).equals(pm)).toBe(true);
    const childId = /saved: .*\/([^/]+)\.json/.exec(h.err())![1];
    const child = (await loadRun(childId))!;
    expect(child).toMatchObject({ kind: "recheck", parentRunId: parent.runId, mode: "review", members: ["claude"] });
    expect(child.recheck!.rows.map((r) => r.status)).toEqual(["resolved", "still_present"]);

    const lh = harness();
    expect(await logCommand(parseArgs(["log"]), lh.deps)).toBe(0);
    expect(lh.out()).toContain(`recheck of ${parent.runId}: 1 resolved · 1 still_present · 0 cant_tell`);
    const lm = harness();
    await logCommand(parseArgs(["log", "--mode", "review"]), lm.deps);
    expect(lm.out()).toContain(childId);
    const ls = harness();
    await logCommand(parseArgs(["log", childId]), ls.deps);
    expect(ls.out()).toContain("## Recheck");
    expect(ls.out()).toMatch(/#1 resolved a\.ts — .*\(cites a\.ts:2: safe\(\)\)/);
    expect(ls.out()).toContain("#2 still_present");

    for (const argv of [["follow", "next?"], ["follow", "--run", childId, "next?"]]) {
      const fh = harness((p) => (p.includes("chairman") ? "V" : "answer"));
      expect(await followCommand(parseArgs(argv), fh.deps, argv, null)).toBe(0);
      expect(fh.err()).toContain(`following ${parent.runId} (review`);
      const saved = /saved: .*\/([^/]+)\.json/.exec(fh.err())![1];
      expect((await loadRun(saved))!.parentRunId).toBe(parent.runId);
    }
  });

  it("See it run: preview then a real recheck through main", async () => {
    const { runId } = await seedParent();
    write("a.ts", FIXED_A); write("b.ts", "b\nfixed()\n");
    const base = g("rev-parse", "HEAD");
    const p = harness();
    expect(await recheck(p, runId, "all", "--preview")).toBe(0);
    for (const s of [`recheck of ${runId}`, "#1", "#2", "a.ts", "b.ts", base.slice(0, 7), "evidence: ", "0 calls now / 0 or 1 on execution"]) expect(p.out()).toContain(s);
    expect(p.c.doctor).toBe(0);
    expect(p.c.asks).toHaveLength(0);
    const h = harness(() => reply([{ id: 1, status: "resolved", line: 2 }, { id: 3, status: "resolved", line: 2 }]));
    const code = await recheck(h, runId, "1,3");
    expect([0, 3]).toContain(code);
    expect(h.out().split("\n").filter((l) => /^#\d /.test(l))).toHaveLength(2);
    expect(h.c.asks).toHaveLength(1);
  });
});

describe("recheck of an untracked-addition review", () => {
  const stillPresent = () => JSON.stringify({ results: [{ id: 1, status: "still_present", reason: "same", line: 2, quote: "bad()" }] });
  async function seedUntracked(): Promise<string> {
    mkdirSync(join(repo, "src")); write("src/new.ts", "const n = 1;\nbad()\n");
    const cap = captureDiff({ selector: "worktree", paths: ["src/new.ts"], includeUntracked: true }, repo, { strict: true, workspace: repo });
    const findings = validateFindings([{ path: "src/new.ts", line: 2, side: "new", severity: "major", title: "N1", evidence: "bad()", impact: "bad" }], parseUnifiedDiff(cap.artifact));
    const runId = makeRunId();
    await saveRun(buildRunRecord(
      { runId, question: "review", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [], findings },
      { timestamp: "2026-12-01T00:00:00.000Z", mode: "review", effort: "medium", members: ["claude", "codex"], artifact: cap.artifact, artifactSource: cap.source, workspace: repo },
    ));
    return runId;
  }

  it("makes one call before and after staging and saves a recheck record each time", async () => {
    const id = await seedUntracked();
    for (const staged of [false, true]) {
      if (staged) g("add", "src/new.ts");
      const h = harness(stillPresent);
      expect(await recheck(h, id, "1"), `staged=${staged}`).toBe(3);
      expect(h.c.asks).toHaveLength(1);
      expect(h.c.asks[0]).toContain("+2| bad()");
      expect(h.out()).toContain("#1 still_present src/new.ts");
    }
    const kinds = (await Promise.all(runFiles().map((f) => loadRun(f.slice(0, -5))))).map((r) => r?.kind);
    expect(kinds.filter((k) => k === "recheck")).toHaveLength(2);
  });
  it("a removed path settles cant_tell with zero calls, and an over-size file exits 2 with zero calls", async () => {
    const id = await seedUntracked();
    rmSync(join(repo, "src/new.ts"));
    const gone = harness(stillPresent);
    expect(await recheck(gone, id, "1", "--no-save")).toBe(3);
    expect(gone.out()).toContain("#1 cant_tell src/new.ts");
    expect(gone.c.asks).toHaveLength(0);
    write("src/new.ts", "x".repeat(72_001));
    const big = harness(stillPresent);
    expect(await recheck(big, id, "1", "--no-save")).toBe(2);
    expect(settled(big)).toEqual({ doctor: 0, verify: 0, asks: 0 });
  });
});

describe("recheck citation scope", () => {
  const lines = (edits: Record<number, string> = {}) => Array.from({ length: 16 }, (_, i) => edits[i + 1] ?? `L${i + 1}`).join("\n") + "\n";
  /** A parent over a.ts with edits at the given lines (a fresh base commit holds the plain file). */
  async function seedEdits(edits: Record<number, string>, ...findingLines: number[]) {
    write("a.ts", lines()); g("add", "a.ts"); g("commit", "-qm", "long base");
    write("a.ts", lines(edits));
    const cap = captureDiff({ selector: "worktree", paths: [] }, repo, { strict: true, workspace: repo });
    const raw = findingLines.map((line, i) => ({ path: "a.ts", line, side: "new", severity: "major", title: `F${i + 1}`, evidence: edits[line], impact: "bad" }));
    return seedParent({ findings: validateFindings(raw, parseUnifiedDiff(cap.artifact)) });
  }
  const capture = (): { member: (id: string) => CouncilMember; schemas: unknown[]; prompts: string[]; reply: { v: string } } => {
    const schemas: unknown[] = [], prompts: string[] = [], r = { v: "{}" };
    return {
      schemas, prompts, reply: r,
      member: (id) => ({ id, name: id, async *ask(p: string, _s: AbortSignal, o?: { jsonSchema?: unknown }) { prompts.push(p); schemas.push(o?.jsonSchema); yield r.v; } }) as CouncilMember,
    };
  };

  it.each([["separate hunks", { 3: "X3", 12: "Y12" }, [3, 12]], ["one Git hunk", { 3: "X3", 7: "Y7" }, [3, 7]]] as const)("an edit replaced by one on the line above settles cant_tell with no model call (%s)", async (_n, edits, at) => {
    const { runId } = await seedEdits(edits, ...at);
    write("a.ts", lines({ 2: "N2", [at[1]]: edits[at[1]] })); // first edit gone, its neighbour changed, second stays
    const h = harness();
    expect(await recheck(h, runId, "1", "--json", "--no-save")).toBe(3);
    const doc = JSON.parse(h.out());
    expect(doc.rows[0]).toMatchObject({ status: "cant_tell", reasonCode: "current_region_unmatched" });
    expect(doc.diagnostics.settled[0]).toMatchObject({ id: 1, reasonCode: "current_region_unmatched" });
    expect(h.c).toMatchObject({ doctor: 0, readiness: 0, roster: 0 });
    expect(h.c.asks).toHaveLength(0);
    const t = harness();
    await recheck(t, runId, "1", "--no-save");
    expect(t.out()).toContain("no model call; all findings settled as cant_tell");
  });

  it("a mixed selection asks once, with a schema enum of the pending id only and evidence of its region only", async () => {
    const { runId } = await seedEdits({ 3: "X3", 12: "Y12" }, 3, 12);
    write("a.ts", lines({ 2: "N2", 12: "Y12fixed" }));
    const cap = capture();
    cap.reply.v = JSON.stringify({ results: [{ id: 2, status: "resolved", reason: "ok", line: 12, quote: "Y12fixed" }] });
    const h = harness(undefined, { member: cap.member });
    expect(await recheck(h, runId, "1,2", "--no-save")).toBe(3);
    expect(cap.prompts).toHaveLength(1);
    expect((cap.schemas[0] as any).properties.results.items.properties.id.enum).toEqual([2]);
    expect(cap.prompts[0]).not.toContain("Finding #1");
    expect(h.out()).toContain("#2 resolved a.ts");
  });

  it("preview prints the settled rows and the call line for each case", async () => {
    const { runId } = await seedEdits({ 3: "X3", 12: "Y12" }, 3, 12);
    write("a.ts", lines({ 2: "N2", 12: "Y12" }));
    const all = harness();
    expect(await recheck(all, runId, "1", "--preview")).toBe(0);
    expect(all.out()).toContain("#1 cant_tell a.ts");
    expect(all.out()).toContain("0 calls now / 0 on execution");
    const some = harness();
    await recheck(some, runId, "1,2", "--preview");
    expect(some.out()).toContain("0 calls now / 0 or 1 on execution");
    write("a.ts", lines({ 12: `Y${"x".repeat(25000)}` }));
    const over = harness();
    expect(await recheck(over, runId, "2", "--preview")).toBe(2);
    expect(over.out()).toContain("0 calls now / execution refused");
    expect(over.out()).not.toContain("0 or 1");
  });

  it("oversize evidence exits 2 with zero calls and nothing saved", async () => {
    const { runId } = await seedEdits({ 12: "Y12" }, 12);
    write("a.ts", lines({ 12: `Y${"x".repeat(25000)}` }));
    const before = runCount();
    const h = harness();
    expect(await recheck(h, runId, "1")).toBe(2);
    expect(h.err()).toContain("select fewer findings");
    expect(settled(h)).toEqual({ doctor: 0, verify: 0, asks: 0 });
    expect(runCount()).toBe(before);
  });

  it("an all-settled child is saved with calls 0 and the citation scope", async () => {
    const { runId } = await seedEdits({ 3: "X3", 12: "Y12" }, 3, 12);
    write("a.ts", lines({ 2: "N2", 12: "Y12" }));
    const h = harness();
    await recheck(h, runId, "1");
    const child = (await loadRun(readdirSync(join(home, "runs")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).find((id) => id !== runId && !id.includes(".md"))!))!;
    expect(child.recheck).toMatchObject({ calls: 0, citationScope: "matched_region_v1", evidence: "" });
    expect(child.recheck!.rows[0].reasonCode).toBe("current_region_unmatched");
  });
});
