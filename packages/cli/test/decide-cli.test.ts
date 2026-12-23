import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, Effort, loadRun, MemberError, mockMember, RunRecord, UNRANKED_NOTE } from "@council/engine";
import { main } from "../src/main.js";
import type { RunDeps } from "../src/run.js";
import { stubStdin } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let repo: string, other: string, bin: string, home: string, phome: string;
let savedPath: string | undefined, savedHome: string | undefined;
const git = (cwd: string, ...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();
const runsDir = () => join(home, "runs");
const runFiles = () => { try { return readdirSync(runsDir()).filter((f) => f.endsWith(".json")); } catch { return []; } };
const lastId = () => runFiles().map((f) => f.slice(0, -5)).sort().pop()!;

let restoreStdin: () => void;
beforeEach(() => {
  restoreStdin = stubStdin();
  repo = mk("council-decide-repo-"); other = mk("council-decide-other-"); bin = mk("council-decide-bin-"); home = mk("council-decide-home-"); phome = mk("council-decide-ph-");
  symlinkSync(GIT, join(bin, "git"));
  for (const d of [repo, other]) git(d, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "keep\nend\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  writeFileSync(join(repo, "a.ts"), "keep\nconst risky = eval(x);\nend\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE;
  for (const d of [repo, other, bin, home, phome]) rmSync(d, { recursive: true, force: true });
});

interface H { deps: RunDeps; out: () => string; err: () => string; asks: string[]; efforts: Effort[]; c: { doctor: number; roster: number; verify: number; lroster: number } }
function harness(respond: (prompt: string, id: string) => string = () => OK, opts: { notOk?: string[]; member?: (id: string) => CouncilMember; cwd?: string } = {}): H {
  let o = "", e = "";
  const asks: string[] = [], efforts: Effort[] = [];
  const c = { doctor: 0, roster: 0, verify: 0, lroster: 0 };
  const make = (id: string) => opts.member?.(id) ?? mockMember({ id, respond: (p) => { asks.push(p); return respond(p, id); } });
  const deps: RunDeps = {
    roster: (ids, effort) => { c.roster++; efforts.push(effort); return ids.map(make); },
    doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: !opts.notOk?.includes(memberId), ...(opts.notOk?.includes(memberId) ? { error: "not found" } : {}) })); },
    localOllama: { verify: async () => { c.verify++; }, roster: (ids) => { c.lroster++; return ids.map(make); } },
    cwd: opts.cwd ?? repo, policyHome: phome,
    out: (s) => { o += s + "\n"; }, err: (s) => { e += s + "\n"; },
  };
  return { deps, out: () => o, err: () => e, asks, efforts, c };
}
const go = (h: H, ...argv: string[]) => main(argv, h.deps, false) as Promise<number>;
const load = (): Promise<RunRecord> => loadRun(lastId()).then((r) => r!);



const HOLD = "## Verdict\nHold: defer the launch until the load test passes.\n\n## Deciding constraint\nCONSTRAINT-BODY\n\n## Evidence that would change it\nEVIDENCE-BODY\n\n## Points of contention\nCONTENTION-BODY\n\n## Dissent\nDISSENT-BODY";
const BODIES = ["defer the launch until the load test passes.", "CONSTRAINT-BODY", "EVIDENCE-BODY", "CONTENTION-BODY", "DISSENT-BODY"];
const respond = (opts: { chairFails?: boolean } = {}) => (p: string, id: string): string => {
  if (p.includes("You are the chairman")) {
    if (opts.chairFails) throw new MemberError(id, "exit", "chair boom");
    return HOLD;
  }
  if (p.includes('"ranking"')) {
    const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
    return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
  }
  return `opening by ${id}`;
};
const ARGS = ["decide", "ship v2?", "--members", "claude,codex,gemini", "--rounds", "0"];
const once = (s: string, b: string) => expect(s.split(b).length).toBe(2);
const ordered = (s: string, parts: string[]) => { const p = parts.map((x) => s.indexOf(x)); expect(p.every((v, i) => v >= 0 && (i === 0 || v > p[i - 1]))).toBe(true); };

describe("decide hold through the CLI", () => {
  it("see it run: hold verdict, five sections once each, exit 0", async () => {
    const h = harness(respond());
    expect(await go(h, ...ARGS, "--no-save")).toBe(0);
    for (const b of BODIES) once(h.out(), b);
    ordered(h.out(), [BODIES[0], "Deciding constraint", BODIES[1], "Evidence that would change it", BODIES[2], "Points of contention", BODIES[3], "Dissent", BODIES[4]]);
  });
  it("--json: one document with the parsed hold", async () => {
    const h = harness(respond());
    expect(await go(h, ...ARGS, "--json", "--no-save")).toBe(0);
    const j = JSON.parse(h.out());
    expect(j.verdictSections).toMatchObject({ disposition: "hold", decidingConstraint: "CONSTRAINT-BODY", evidenceThatWouldChangeIt: "EVIDENCE-BODY", contention: "CONTENTION-BODY", dissent: "DISSENT-BODY" });
    expect(h.err()).not.toBe("");
  });
  it("save, reload, log and PR round-trip", async () => {
    const h = harness(respond());
    expect(await go(h, ...ARGS, "--json")).toBe(0);
    const j = JSON.parse(h.out());
    const id = lastId();
    expect((await load()).transcript.verdictSections).toEqual(j.verdictSections);
    const h2 = harness(respond());
    expect(await go(h2, "log", id)).toBe(0);
    for (const b of BODIES) once(h2.out(), b);
    ordered(h2.out(), ["## Verdict", "## Deciding constraint", "## Evidence that would change it", "## Points of contention", "## Dissent"]);
    const h3 = harness(respond());
    expect(await go(h3, ...ARGS, "--format", "pr")).toBe(0);
    expect(h3.out().startsWith("## Council decision")).toBe(true);
    const h4 = harness(respond());
    expect(await go(h4, "log", lastId(), "--format", "pr")).toBe(0);
    expect(h4.out()).toBe(h3.out());
  });
  it("single-answer path is unchanged", async () => {
    const h = harness(respond(), { notOk: ["codex"] });
    expect(await go(h, "decide", "ship v2?", "--members", "claude,codex", "--rounds", "0", "--no-save")).toBe(0);
    const h2 = harness(respond(), { notOk: ["codex"] });
    expect(await go(h2, "decide", "ship v2?", "--members", "claude,codex", "--rounds", "0", "--no-save", "--format", "pr")).toBe(3);
  });
  it("a chair that always throws exits 3", async () => {
    const h = harness(respond({ chairFails: true }));
    expect(await go(h, ...ARGS, "--no-save")).toBe(3);
  });
});
