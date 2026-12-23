import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, Effort, loadRun, MemberError, mockMember, RunRecord, UNRANKED_NOTE } from "@council/engine";
import { main } from "../src/main.js";
import type { RunDeps } from "../src/run.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
let repo: string, other: string, bin: string, home: string, phome: string;
let savedPath: string | undefined, savedHome: string | undefined;
const git = (cwd: string, ...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();
const runsDir = () => join(home, "runs");
const runFiles = () => { try { return readdirSync(runsDir()).filter((f) => f.endsWith(".json")); } catch { return []; } };
const lastId = () => runFiles().map((f) => f.slice(0, -5)).sort().pop()!;

beforeEach(() => {
  repo = mk("council-unranked-repo-"); other = mk("council-unranked-other-"); bin = mk("council-unranked-bin-"); home = mk("council-unranked-home-"); phome = mk("council-unranked-ph-");
  symlinkSync(GIT, join(bin, "git"));
  for (const d of [repo, other]) git(d, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "keep\nend\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  writeFileSync(join(repo, "a.ts"), "keep\nconst risky = eval(x);\nend\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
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


const FIND = { path: "a.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "const risky = eval(x);", impact: "rce" };
const CHAIR = "VERDICT: do not ship.\n\n```json\n" + JSON.stringify({ findings: [FIND] }) + "\n```";
const respond = (opts: { chairFails?: boolean } = {}) => (p: string, id: string): string => {
  if (p.includes("You are the chairman")) {
    if (opts.chairFails) throw new MemberError(id, "exit", "chair boom");
    return CHAIR;
  }
  if (p.includes('"ranking"')) return "not json";
  if (id === "local-qwen") throw new MemberError(id, "exit", "qwen boom");
  return `opening by ${id}`;
};
const ARGS = ["review", "--diff", "--rounds", "2"];

describe("unranked fallback through the CLI", () => {
  it("see it run: all ballots fail, ten calls, PR on stdout, note on stderr", async () => {
    const h = harness(respond());
    expect(await go(h, ...ARGS, "--format", "pr", "--members", "claude,codex,gemini")).toBe(0);
    expect(h.out().startsWith("## Council review")).toBe(true);
    expect(h.out()).toContain("### Warnings");
    expect(h.out()).toContain("Unranked: no valid peer ballots");
    expect(h.out()).toContain("Contributors: claude, codex, gemini");
    expect(h.asks).toHaveLength(10);
    expect(h.err().split(UNRANKED_NOTE).length - 1).toBe(1);
    expect(h.out()).not.toContain(UNRANKED_NOTE);
  });

  it("output acceptance: live and saved PR text match, skip and failure are warned", async () => {
    const h = harness(respond(), { notOk: ["local-gemma"] });
    expect(await go(h, ...ARGS, "--format", "pr", "--members", "claude,codex,gemini,local-qwen,local-gemma")).toBe(0);
    const out = h.out();
    expect(out).toContain("Contributors: claude, codex, gemini");
    expect(out).toContain("Skipped local-gemma: not found");
    expect(out).toContain("local-qwen failed in answer: exited with an error");
    const id = lastId();
    const h2 = harness(respond());
    expect(await go(h2, "log", id, "--format", "pr")).toBe(0);
    expect(h2.out()).toBe(out);
    expect(readFileSync(join(runsDir(), `${id}.md`), "utf8")).toContain("- ranking: no valid ballots (unranked synthesis)");
  });

  it("--json carries the fallback fields", async () => {
    const h = harness(respond());
    expect(await go(h, ...ARGS, "--json", "--no-save", "--members", "claude,codex,gemini")).toBe(0);
    const j = JSON.parse(h.out());
    expect(j.rankingFallback).toBe("no_valid_ballots");
    expect(j.chairInputMemberIds).toEqual(["claude", "codex", "gemini"]);
  });

  it("a failed fallback chair exits 3 with no PR on stdout", async () => {
    const h = harness(respond({ chairFails: true }));
    expect(await go(h, ...ARGS, "--format", "pr", "--no-save", "--members", "claude,codex,gemini")).toBe(3);
    expect(h.out()).toBe("");
  });
});
