import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, Effort, loadRun, MemberError, mockMember, reviewSoloPrompt, RunRecord, soloDiffPrompt, writePolicy } from "@council/engine";
import { main } from "../src/main.js";
import type { RunDeps } from "../src/run.js";
import { stubStdin } from "./helpers/main-harness.js";
import { withVirtualTime } from "./helpers/virtual-time.js";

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
  vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434"); // a developer's remote OLLAMA_HOST must not leak into local-only routing
  repo = mk("council-solo-repo-"); other = mk("council-solo-other-"); bin = mk("council-solo-bin-"); home = mk("council-solo-home-"); phome = mk("council-solo-ph-");
  symlinkSync(GIT, join(bin, "git"));
  for (const d of [repo, other]) git(d, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "keep\nend\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  writeFileSync(join(repo, "a.ts"), "keep\nconst risky = eval(x);\nend\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  vi.unstubAllEnvs();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE;
  for (const d of [repo, other, bin, home, phome]) rmSync(d, { recursive: true, force: true });
});

const good = { path: "a.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "const risky = eval(x);", impact: "rce" };
const bad = { ...good, line: 77 };
const blk = (s: unknown) => "```json\n" + (typeof s === "string" ? s : JSON.stringify(s)) + "\n```";
const PROSE = "Looks risky overall.";
const OK = `${PROSE}\n\n${blk({ findings: [good] })}`;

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

describe("one-reviewer diff review", () => {
  it("see it run: explicit singleton, --format pr", async () => {
    const h = harness();
    expect(await go(h, "review", "--diff", "--members", "codex", "--format", "pr")).toBe(0);
    expect(h.out().startsWith("Independent diff review · one reviewer (codex)")).toBe(true);
    expect(h.out()).toContain("- #1 ");
    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]).not.toContain("chairman");
    const rec = await load();
    expect(h.asks[0]).toBe(reviewSoloPrompt(rec.question, rec.artifact!));
    expect(rec.members).toEqual(["codex"]);
    expect(rec.transcript.outcome).toBe("solo_review");
    expect(rec.transcript.findings!.items[0]).toMatchObject({ path: "a.ts", line: 2 });
  });

  it("solo review grounds a finding on an addition", async () => {
    mkdirSync(join(repo, "src")); writeFileSync(join(repo, "src/new.ts"), "const a = 1;\nconst b = eval(y);\n");
    const onNew = { path: "src/new.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "const b = eval(y);", impact: "rce" };
    const h = harness(() => `${PROSE}\n\n${blk({ findings: [onNew] })}`);
    expect(await go(h, "review", "--diff", "--include-untracked", "--path", "src/new.ts", "--members", "codex")).toBe(0);
    const rec = await load();
    expect(rec.transcript.outcome).toBe("solo_review");
    expect(rec.transcript.findings!.items).toMatchObject([{ path: "src/new.ts", line: 2, side: "new" }]);
  });

  it("preflight singleton records only the reviewer and the skipped member", async () => {
    const h = harness(undefined, { notOk: ["claude"] });
    expect(await go(h, "review", "--diff", "--members", "claude,codex")).toBe(0);
    expect(h.asks).toHaveLength(1);
    const rec = await load();
    expect(rec.members).toEqual(["codex"]);
    expect(rec.skippedMembers?.map((s) => s.memberId)).toEqual(["claude"]);
    expect(rec.transcript.outcome).toBe("solo_review");
  });

  it("critique singleton uses the critique solo prompt", async () => {
    const h = harness();
    expect(await go(h, "critique", "--diff", "--members", "codex")).toBe(0);
    const rec = await load();
    expect(h.asks).toEqual([soloDiffPrompt("critique", "", rec.artifact!)]);
    expect(rec.transcript.outcome).toBe("solo_review");
  });

  it("grounding: dropped, empty, missing and malformed findings all exit 0", async () => {
    let h = harness(() => `${PROSE}\n\n${blk({ findings: [good, bad] })}`);
    expect(await go(h, "review", "--diff", "--members", "codex", "--no-save")).toBe(0);
    expect(h.out()).toContain("Validation rejected 1 proposed finding.");
    h = harness(() => `${PROSE}\n\n${blk({ findings: [] })}`);
    expect(await go(h, "review", "--diff", "--members", "codex", "--no-save", "--format", "pr")).toBe(0);
    expect(h.out()).toContain("No findings reported for the captured patch.");
    for (const reply of [PROSE, `${PROSE}\n\n${blk("{nope")}`]) {
      h = harness(() => reply);
      expect(await go(h, "review", "--diff", "--members", "codex", "--no-save", "--format", "pr")).toBe(0);
      expect(h.out()).toContain("Findings unavailable (");
    }
  });

  it("solo [] reply: text, saved md and --json say empty; prose only is unavailable; findings-only still fails", async () => {
    const empty = `${PROSE}\n\n${blk({ findings: [] })}`;
    let h = harness(() => empty);
    expect(await go(h, "review", "--diff", "--members", "codex")).toBe(0);
    expect(h.out()).toContain("No findings reported for the captured patch.");
    expect(h.asks).toHaveLength(1);
    const md = readFileSync(join(runsDir(), `${lastId()}.md`), "utf8");
    expect(md).toContain("No findings reported for the captured patch.");
    h = harness(() => empty);
    expect(await go(h, "review", "--diff", "--members", "codex", "--no-save", "--json")).toBe(0);
    expect(JSON.parse(h.out()).findingsResultStatus).toBe("empty");
    h = harness(() => PROSE);
    expect(await go(h, "review", "--diff", "--members", "codex", "--no-save")).toBe(0);
    expect(h.out()).toContain("Findings unavailable (no findings block).");
    expect(h.asks).toHaveLength(1);
    h = harness(() => blk({ findings: [good] }));
    expect(await go(h, "review", "--diff", "--members", "codex", "--no-save")).toBe(1);
    expect(h.asks).toHaveLength(1);
  });

  it("failure exits", async () => {
    for (const extra of [[], ["--json"], ["--format", "pr"]]) {
      const h = harness(() => blk({ findings: [good] }));
      expect(await go(h, "review", "--diff", "--members", "codex", "--no-save", ...extra)).toBe(1);
      if (extra[0] === "--format") expect(h.out()).toBe("");
    }
    const t = harness(() => { throw new MemberError("codex", "timeout", "idle"); });
    expect(await go(t, "review", "--diff", "--members", "codex", "--no-save")).toBe(1);
    const before = runFiles().length;
    const c = harness(undefined, { member: (id) => ({ id, name: id, async *ask(): AsyncIterable<string> { process.emit("SIGINT", "SIGINT"); throw new MemberError(id, "cancelled", "aborted"); } }) });
    expect(await go(c, "review", "--diff", "--members", "codex", "--json")).toBe(130);
    process.exitCode = undefined;
    expect(c.out()).toBe("");
    expect(runFiles().length).toBe(before);
  });

  it("clean stdout: json is one document, pr has no progress, text shows prose once", async () => {
    let h = harness();
    expect(await go(h, "review", "--diff", "--members", "codex", "--json", "--no-save")).toBe(0);
    const j = JSON.parse(h.out());
    expect(j).toMatchObject({ outcome: "solo_review", soloReview: { memberId: "codex" } });
    expect(j.findings.items).toHaveLength(1);
    expect(j.usage).toHaveLength(1);
    h = harness();
    await go(h, "review", "--diff", "--members", "codex", "--format", "pr", "--no-save");
    expect(h.out()).not.toContain("===");
    expect(h.out()).not.toContain("done:");
    expect(h.err()).not.toContain(PROSE);
    h = harness();
    await go(h, "review", "--diff", "--members", "codex", "--no-save");
    expect(h.out().split(PROSE).length - 1).toBe(1);
    expect(h.out()).not.toContain("no verdict");
  });

  it("live PR output equals log --format pr, and ids match", async () => {
    const h = harness();
    await go(h, "review", "--diff", "--members", "codex", "--format", "pr");
    const id = lastId();
    const l = harness();
    expect(await go(l, "log", id, "--format", "pr")).toBe(0);
    expect(l.out()).toBe(h.out());
    const t = harness();
    await go(t, "review", "--diff", "--members", "codex", "--no-save");
    for (const s of [t.out(), h.out(), l.out()]) { expect(s).toContain("#1 "); expect(s).toContain("a.ts:2"); }
  });

  it("quick: finishes past the chair-reserve cutoff, and still obeys the deadline", async () => {
    const slow = (id: string): CouncilMember => ({ id, name: id, async *ask() { await new Promise((r) => setTimeout(r, 6500)); yield OK; } });
    const h = harness(undefined, { member: slow });
    // 1 ms steps: the deadline now also counts the real Git preparation, which must not eat the virtual budget
    expect(await withVirtualTime(() => go(h, "review", "--diff", "--members", "codex", "--quick", "--deadline", "10"), 1)).toBe(0);
    expect(h.efforts).toEqual(["low"]);
    expect((await load()).transcript.outcome).toBe("solo_review");
    let started = false;
    const hang = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(_p, signal) { started = true; await new Promise<void>((_, rej) => signal.addEventListener("abort", () => rej(new MemberError(id, "cancelled", "aborted")))); yield ""; },
    });
    const d = harness(undefined, { member: hang });
    // The clock only moves once the reviewer is running, so the deadline ends the hung member, not the real Git preparation.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let done = false;
      const p = go(d, "review", "--diff", "--members", "codex", "--quick", "--deadline", "10", "--no-save").finally(() => { done = true; });
      for (const until = Date.now() + 8000; !started && !done && Date.now() < until;) await new Promise((r) => setImmediate(r));
      expect(started, "the reviewer's ask() started before the clock moved").toBe(true);
      while (!done) await vi.advanceTimersByTimeAsync(250);
      expect(await p).toBe(1);
    } finally { vi.useRealTimers(); }
    expect(d.err()).toContain("deadline reached after 10s");
  }, 20_000); // two real Git captures; the default 5 s flakes under a loaded full run

  it("local-only uses only the loopback route", async () => {
    await writePolicy(phome, repo, { localOnly: true, noSave: false });
    const h = harness();
    expect(await go(h, "review", "--diff", "--members", "local-qwen", "--no-save", "--json")).toBe(0);
    expect(h.c).toMatchObject({ doctor: 0, roster: 0, verify: 1, lroster: 1 });
    expect(JSON.parse(h.out()).outcome).toBe("solo_review");
  });

  it("no-save: flag and policy write nothing", async () => {
    expect(await go(harness(), "review", "--diff", "--members", "codex", "--no-save")).toBe(0);
    expect(runFiles()).toEqual([]);
    await writePolicy(phome, repo, { localOnly: false, noSave: true });
    expect(await go(harness(), "review", "--diff", "--members", "codex")).toBe(0);
    expect(runFiles()).toEqual([]);
  });

  it("log list tags the run", async () => {
    await go(harness(), "review", "--diff", "--members", "codex");
    const l = harness();
    await go(l, "log");
    expect(l.out()).toContain(lastId());
    expect(l.out()).toContain("one reviewer (codex)");
    expect(l.out()).toContain(PROSE);
    expect(l.out()).not.toContain("(no verdict)");
  });

  it("recheck: preview, real call, parent untouched; rejects unusable parents", async () => {
    await go(harness(), "review", "--diff", "--members", "codex");
    const id = lastId();
    const file = join(runsDir(), `${id}.json`);
    const bytes = readFileSync(file);
    const p = harness();
    expect(await go(p, "review", "--recheck", id, "--finding", "1", "--preview")).toBe(0);
    expect(p.out()).toContain("member: codex");
    expect(p.out()).toContain("parent: one-reviewer review by codex");
    expect(p.asks).toHaveLength(0);
    const r = harness(() => JSON.stringify({ results: [{ id: 1, status: "still_present", reason: "x", line: 2, quote: "const risky = eval(x);" }] }));
    expect(await go(r, "review", "--recheck", id, "--finding", "1", "--no-save")).toBe(3);
    expect(r.asks).toHaveLength(1);
    expect(r.out()).toContain("parent: one-reviewer review by codex");
    expect(readFileSync(file).equals(bytes)).toBe(true);
    // Another workspace.
    const o = harness(undefined, { cwd: other });
    expect(await go(o, "review", "--recheck", id, "--finding", "1")).toBe(2);
    expect(o.err()).toContain("parent run is from another workspace");
    // No usable findings.
    for (const reply of [PROSE, `${PROSE}\n\n${blk({ findings: [] })}`]) {
      await go(harness(() => reply), "review", "--diff", "--members", "codex");
      const e = harness();
      expect(await go(e, "review", "--recheck", lastId(), "--finding", "1")).toBe(2);
      expect(e.err()).toContain("parent run has no usable findings");
    }
  });

  it("recheck defaults to the saved local solo reviewer", async () => {
    await writePolicy(phome, repo, { localOnly: true, noSave: false });
    expect(await go(harness(), "review", "--diff", "--members", "local-deepseek")).toBe(0);
    const p = harness();
    expect(await go(p, "review", "--recheck", lastId(), "--finding", "1", "--preview")).toBe(0);
    expect(p.out()).toContain("member: local-deepseek");
    const m = harness();
    expect(await go(m, "review", "--recheck", lastId(), "--finding", "1", "--preview", "--members", "local-qwen")).toBe(0);
    expect(m.out()).toContain("member: local-qwen");
  });

  it("follow labels the prior review and keeps the patch", async () => {
    await go(harness(), "review", "--diff", "--members", "codex");
    const parent = await load();
    const f = harness(() => "answer");
    expect(await go(f, "follow", "next?")).toBe(0);
    expect(f.asks).toHaveLength(1);
    expect(f.asks[0]).toContain("Prior one-reviewer review (codex; not a council verdict):");
    expect(f.asks[0]).toContain(parent.artifact!.split("\n")[0]);
    const child = await load();
    expect(child.runId).not.toBe(parent.runId);
    expect(child.transcript.findings).toBeUndefined();
    expect(child.transcript.outcome).not.toBe("solo_review");
  });

  it("regressions: partial council, healthy council, non-diff singleton", async () => {
    const h = harness((p, id) => (id === "codex" ? (() => { throw new MemberError(id, "exit", "boom"); })() : "lone answer"));
    expect(await go(h, "review", "--diff", "--members", "claude,codex", "--no-save")).toBe(0);
    const j = harness((p, id) => (id === "codex" ? (() => { throw new MemberError(id, "exit", "boom"); })() : "lone answer"));
    expect(await go(j, "review", "--diff", "--members", "claude,codex", "--format", "pr", "--no-save")).toBe(3);
    expect(j.out()).toBe("");
    await go(harness((p, id) => (id === "codex" ? (() => { throw new MemberError(id, "exit", "boom"); })() : "lone answer")), "review", "--diff", "--members", "claude,codex");
    const part = await load();
    expect(part.transcript).toMatchObject({ outcome: "single_member_answer" });
    expect(part.transcript.findings).toBeUndefined();
    expect(part.transcript.soloReview).toBeUndefined();

    const healthy = harness((p) => (/chairman/i.test(p) ? "VERDICT" : "an answer"));
    expect(await go(healthy, "review", "--diff", "--members", "claude,codex", "--rounds", "0")).toBe(0);
    expect((await load()).transcript.outcome).toBe("council_verdict");
    expect(healthy.asks.some((p) => /chairman/i.test(p))).toBe(true);

    const f = harness(() => "plain answer");
    expect(await go(f, "review", "--file", "a.ts", "--members", "codex")).toBe(0);
    expect((await load()).transcript.outcome).toBe("single_member_answer");
    expect(f.asks[0]).not.toContain('"findings"');
  });
});
