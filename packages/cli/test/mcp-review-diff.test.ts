import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildRunRecord, CouncilMember, coverageOf, defaultChairReserveSec, loadRun, renderPrMarkdown, MemberError, mockMember, UNRANKED_NOTE, writePolicy, policyDir } from "@council/engine";
import { bindWorktree, buildMcpServer, mcpCoverage, McpDeps, revalidate } from "../src/mcp.js";
import { captureDiff, renderAddition } from "../src/git-diff.js";
import { main } from "../src/main.js";
import { createHarness } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const git = (cwd: string, ...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();

let repo: string, wt: string, bin: string, home: string, phome: string;
let savedPath: string | undefined, savedHome: string | undefined;
const w = (f: string, c: string | Buffer, dir = wt) => writeFileSync(join(dir, f), c);
const runsDir = () => join(home, "runs");
const runFiles = () => { try { return readdirSync(runsDir()).filter((f) => f.endsWith(".json")); } catch { return []; } };

beforeEach(() => {
  repo = mk("council-rd-repo-"); bin = mk("council-rd-bin-"); home = mk("council-rd-home-"); phome = mk("council-rd-ph-");
  wt = join(mk("council-rd-wtp-"), "wt");
  symlinkSync(GIT, join(bin, "git"));
  git(repo, "init", "-q", "-b", "main");
  w("u.ts", "u0\nold\nend\n", repo); w("a.ts", "a\n", repo); w("ab.ts", "ab\n", repo); w("a*.ts", "star\n", repo); w("big.txt", "x\n", repo);
  w("bin.dat", Buffer.from([0, 1, 2, 3]), repo);
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  wt = realpathSync(wt);
  w("c.ts", "committed\n"); git(wt, "add", "c.ts"); git(wt, "commit", "-qm", "c");
  w("s.ts", "staged\n"); git(wt, "add", "s.ts");
  w("u.ts", "u0\nunstaged\nend\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
  vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE;
  for (const d of [repo, bin, home, phome, join(wt, "..")]) rmSync(d, { recursive: true, force: true });
});

describe("launch binding", () => {
  it("binds repo root, a subdirectory, a relative path and a linked worktree to their real top level", () => {
    mkdirSync(join(repo, "sub"));
    expect(bindWorktree(repo, "/").root).toBe(repo);
    expect(bindWorktree(join(repo, "sub"), "/").root).toBe(repo);
    expect(bindWorktree(".", repo).root).toBe(repo);
    expect(bindWorktree(repo.split("/").pop()!, resolve(repo, "..")).root).toBe(repo);
    expect(bindWorktree(wt, "/").root).toBe(wt);
  });
  it("refuses a non-Git dir, a missing dir and the .git dir", () => {
    const plain = mk("council-rd-plain-");
    for (const d of [plain, "/nonexistent-dir", join(repo, ".git")]) expect(() => bindWorktree(d, "/"), d).toThrow();
    rmSync(plain, { recursive: true, force: true });
  });
  it("revalidate fails after a symlink is retargeted or the worktree is removed", async () => {
    const holder = mk("council-rd-link-");
    const link = join(holder, "link");
    symlinkSync(repo, link);
    const b = bindWorktree(link, "/");
    expect(b.root).toBe(repo);
    await revalidate(b);
    const other = mk("council-rd-other-");
    git(other, "init", "-q", "-b", "main");
    rmSync(link); symlinkSync(other, link);
    await expect(revalidate(b)).rejects.toThrow();
    const wb = bindWorktree(wt, "/");
    await revalidate(wb);
    git(repo, "worktree", "remove", "--force", wt);
    await expect(revalidate(wb)).rejects.toThrow();
    for (const d of [holder, other]) rmSync(d, { recursive: true, force: true });
  });
  it("launch binding times out on a hung git", () => {
    stubGit(); setHang("inside");
    
    const t0 = Date.now();
    expect(() => bindWorktree(wt, "/", 300)).toThrow(/timed out after 300ms/);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(alive(hungPid())).toBe(false);
  });
});

const CHAIR_FIND = (extra: unknown[] = []) => "```json\n" + JSON.stringify({ findings: [{ path: "u.ts", line: 2, side: "new", severity: "major", title: "T", evidence: "unstaged", impact: "bad" }, ...extra] }) + "\n```";
const OLD_FIND = { path: "u.ts", line: 2, side: "old", severity: "minor", title: "O", evidence: "old", impact: "gone" };
const SOLO = (extra: unknown[] = []) => `Prose review.\n\n${CHAIR_FIND(extra)}`;

interface C { doctor: number; roster: number; verify: number; lroster: number; asks: string[]; cwds: Array<string | undefined>; efforts: string[] }
function setup(respond: (p: string, id: string) => string = () => SOLO(), over: Partial<McpDeps> & { notOk?: string[]; member?: (id: string) => CouncilMember } = {}) {
  const c: C = { doctor: 0, roster: 0, verify: 0, lroster: 0, asks: [], cwds: [], efforts: [] };
  const make = (id: string) => over.member?.(id) ?? mockMember({ id, respond: (p) => { c.asks.push(p); return respond(p, id); } });
  const { notOk, member: _m, ...rest } = over;
  const d: McpDeps = {
    roster: (ids, effort, cwd) => { c.roster++; c.cwds.push(cwd); c.efforts.push(effort); return ids.map(make); },
    doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: !notOk?.includes(memberId), ...(notOk?.includes(memberId) ? { error: "not found" } : {}) })); },
    save: async () => {},
    policyHome: phome,
    worktree: { launchPath: wt, root: wt },
    localOllama: { verify: async () => { c.verify++; }, roster: (ids) => { c.lroster++; return ids.map(make); } },
    ...rest,
  };
  return { c, d };
}
async function connect(d: McpDeps) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer(d);
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
async function review(d: McpDeps, args: Record<string, unknown> = {}, opts?: { signal?: AbortSignal; onprogress?: (p: any) => void }): Promise<any> {
  const { client, close } = await connect(d);
  try { return await client.callTool({ name: "review_diff", arguments: { members: ["claude"], ...args } }, opts); } finally { await close(); }
}
const none = (c: C) => expect([c.doctor, c.roster, c.verify, c.asks.length]).toEqual([0, 0, 0, 0]);

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Replaces the stub PATH's git with a script that hangs ignoring SIGTERM (`exec sleep`, pid in bin/pid) on the target in bin/target, else runs real git.
 *  Targets: inside (--is-inside-work-tree), top1 / top2 (the 1st / 2nd --show-toplevel since resetHang), top (every --show-toplevel);
 *  rmgit2 removes the cwd's .git just before the 2nd --show-toplevel. */
function stubGit() {
  rmSync(join(bin, "git"), { force: true });
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh", `bin="${bin}"`, 't=$(/bin/cat "$bin/target" 2>/dev/null)',
    'hang() { trap "" TERM; echo $$ > "$bin/pid"; exec /bin/sleep 30; }',
    'case "$*" in',
    '  *--is-inside-work-tree*) [ "$t" = inside ] && hang;;',
    '  *--show-toplevel*) n=$(/bin/cat "$bin/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$bin/count"; [ "$t" = "top$n" ] || [ "$t" = top ] && hang; [ "$t" = "rmgit$n" ] && /bin/rm -f .git;;',
    "esac", `exec "${GIT}" "$@"`, "",
  ].join("\n"), { mode: 0o755 });
}
const setHang = (target: string) => { writeFileSync(join(bin, "target"), target); rmSync(join(bin, "count"), { force: true }); rmSync(join(bin, "pid"), { force: true }); };
const hungPid = () => Number(readFileSync(join(bin, "pid"), "utf8"));

describe("review_diff inputs and capture", () => {
  it("is listed only with a worktree binding", async () => {
    const a = await connect(setup(undefined, { worktree: undefined }).d);
    expect((await a.client.listTools()).tools.map((t) => t.name)).toEqual(["ask_council", "preview_council"]);
    await a.close();
    const b = await connect(setup().d);
    expect((await b.client.listTools()).tools.map((t) => t.name)).toEqual(["ask_council", "preview_council", "review_diff", "recheck_diff"]);
    await b.close();
  });

  it("each selector sees its own change, and members start in the bound root", async () => {
    const files = async (args: Record<string, unknown>) => {
      const { c, d } = setup();
      const r = await review(d, args);
      expect(r.isError).toBeFalsy();
      expect(c.cwds).toEqual([wt]);
      return { names: r.structuredContent.coverage.files.map((f: any) => f.path).sort(), prompt: c.asks[0] as string, sc: r.structuredContent };
    };
    const wk = await files({});
    expect(wk.names).toEqual(["s.ts", "u.ts"]);
    expect(wk.sc).toMatchObject({ selector: "worktree" });
    const st = await files({ selector: "staged" });
    expect(st.names).toEqual(["s.ts"]);
    expect(st.prompt).toContain("staged") ;
    expect(st.prompt).not.toContain("unstaged");
    const bs = await files({ selector: "base", base: "main" });
    expect(bs.names).toEqual(["c.ts"]);
    expect(bs.sc).toMatchObject({ selector: "base", base: "main" });
    expect(bs.sc.baseSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("paths are literal, and hostile GIT_* in the server env is ignored", async () => {
    w("a.ts", "a\nchanged\n"); w("ab.ts", "ab\nchanged\n"); w("a*.ts", "star\nchanged\n");
    const r = await review(setup().d, { paths: ["a*.ts"] });
    expect(r.structuredContent.coverage.files.map((f: any) => f.path)).toEqual(["a*.ts"]);
    const sib = mk("council-rd-sib-");
    git(sib, "init", "-q", "-b", "main"); w("zz.ts", "SIB\n", sib);
    process.env.GIT_DIR = join(sib, ".git"); process.env.GIT_WORK_TREE = sib;
    const r2 = await review(setup().d, {});
    expect(r2.structuredContent.coverage.files.map((f: any) => f.path).sort()).not.toContain("zz.ts");
    expect(r2.structuredContent.coverage.files).toHaveLength(5);
    rmSync(sib, { recursive: true, force: true });
  });

  it("rejects bad input with zero probes, roster calls or asks", async () => {
    const long = "r".repeat(257);
    const schema: Array<Record<string, unknown>> = [
      { selector: "nope" }, { mode: "ask" }, { quick: "yes" }, { members: "claude" }, { cwd: "/" }, { artifact: "x" }, { base: long, selector: "base" }, { paths: Array(33).fill("a") }, { paths: ["p".repeat(1025)] },
    ];
    const semantic: Array<Record<string, unknown>> = [
      { selector: "base" }, { selector: "staged", base: "main" }, { selector: "base", base: "-x" }, { selector: "base", base: "a\u0007b" },
      { paths: ["/etc/passwd"] }, { paths: ["a/../b"] }, { paths: ["a\u0001"] }, { paths: [""] }, { members: ["nope"] },
    ];
    for (const args of [...schema, ...semantic]) {
      const { c, d } = setup();
      let r: any;
      try { r = await review(d, args); } catch { r = { isError: true, structuredContent: {} }; }
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.structuredContent?.code, JSON.stringify(args)).toBe("INVALID_INPUT");
      none(c);
    }
  });

  it("still advertises the strict schema", async () => {
    const { client, close } = await connect(setup().d);
    const t = (await client.listTools()).tools.find((x) => x.name === "review_diff")!;
    await close();
    expect(t.inputSchema.additionalProperties).toBe(false);
    expect((t.inputSchema.properties as any).selector.enum).toEqual(["worktree", "staged", "base"]);
    expect((t.inputSchema.properties as any).base.maxLength).toBe(256);
  });

  it("an untracked name in the Omitted header cannot forge a hunk", async () => {
    const forged = "x\ndiff --git zz.ts\n@@ -1 +1 @@\n+forged";
    git(wt, "reset", "-q", "--hard", "HEAD");
    w(forged, "z\n");
    w("bin.dat", Buffer.from([9, 9, 0, 1]));
    const a = setup();
    const r = await review(a.d);
    expect(r.structuredContent.code).toBe("NO_TEXT_HUNKS");
    none(a.c);
    const zz = { path: "zz.ts", line: 1, side: "new", severity: "major", title: "F", evidence: "forged", impact: "x" };
    w("u.ts", "u0\nunstaged\nend\n");
    const b = setup(() => SOLO([zz]));
    const r2 = await review(b.d);
    expect(b.c.asks[0]).toContain("\ndiff --git zz.ts\n");
    expect(r2.structuredContent.findings.map((f: any) => f.path)).toEqual(["u.ts"]);
    expect(r2.structuredContent.droppedCount).toBe(1);
    expect(b.c.asks[0]).not.toContain("SUPPLEMENTAL CONTEXT");
  });

  it("refuses WORKTREE_UNAVAILABLE after the worktree is removed or the launch symlink moves", async () => {
    const holder = mk("council-rd-link-");
    const link = join(holder, "link");
    symlinkSync(repo, link);
    const other = mk("council-rd-other-");
    git(other, "init", "-q", "-b", "main");
    const { c, d } = setup(undefined, { worktree: { launchPath: link, root: repo } });
    rmSync(link); symlinkSync(other, link);
    expect((await review(d)).structuredContent.code).toBe("WORKTREE_UNAVAILABLE");
    git(repo, "worktree", "remove", "--force", wt);
    const s2 = setup();
    expect((await review(s2.d)).structuredContent.code).toBe("WORKTREE_UNAVAILABLE");
    none(c); none(s2.c);
    for (const x of [holder, other]) rmSync(x, { recursive: true, force: true });
  });

  it("refuses WORKTREE_UNAVAILABLE when .git vanishes between revalidation and the policy lookup", async () => {
    stubGit(); setHang("rmgit2");
    const { c, d } = setup();
    const r = await review(d);
    expect(existsSync(join(wt, ".git"))).toBe(false);
    expect(r.structuredContent.code).toBe("WORKTREE_UNAVAILABLE");
    none(c); expect(existsSync(runsDir())).toBe(false);
  });

  it("a corrupt policy refuses before capture, even with no changes", async () => {
    await writePolicy(phome, wt, { localOnly: false, noSave: false });
    for (const f of readdirSync(policyDir(phome))) writeFileSync(join(policyDir(phome), f), "{nope");
    git(wt, "reset", "-q", "--hard", "HEAD");
    const { c, d } = setup();
    expect((await review(d)).structuredContent.code).toBe("POLICY_UNVERIFIABLE");
    none(c);
  });

  it("local-only policy: refuses hosted-only and failed verification, routes local over HTTP, and a later policy applies", async () => {
    const first = setup();
    expect((await review(first.d)).isError).toBeFalsy();
    expect(first.c.doctor).toBe(1);
    await writePolicy(phome, wt, { localOnly: true, noSave: false });
    const hosted = setup();
    expect((await review(hosted.d, { members: ["claude", "codex"] })).structuredContent.code).toBe("POLICY_REFUSED");
    none(hosted.c);
    const failing = setup(undefined, { localOllama: { verify: async () => { throw new Error("down"); }, roster: () => [] } });
    // A failed private pin is no usable roster (FAILED), not a policy refusal.
    expect((await review(failing.d, { members: ["local-qwen"] })).structuredContent.code).toBe("FAILED");
    expect(failing.c.asks).toEqual([]);
    const pv = await review(hosted.d, { members: ["claude", "codex"], preview: true });
    expect(pv.isError).toBeFalsy();
    expect(pv.structuredContent.status).toBe("blocked");
    expect(pv.structuredContent.blockers[0].code).toBe("POLICY_REFUSED");
    const ok = setup();
    const r = await review(ok.d, { members: ["claude", "local-qwen"] });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.policy).toEqual({ localOnly: true, noSave: false, dropped: ["claude"] });
    expect(ok.c).toMatchObject({ doctor: 0, roster: 0, verify: 1, lroster: 1 });
    expect(ok.c.asks).toHaveLength(1);
  });

  it("an ordinary local member that is not ready is skipped with its readiness line", async () => {
    const miss = async (ids: string[]) => ids.map((memberId) => ({
      memberId, tag: "qwen3.5:27b", private: false, endpoint: "http://127.0.0.1:1", daemon: "reachable" as const, install: "missing" as const, ready: false, reason: "not in /api/tags",
    }));
    const { c, d } = setup(undefined, { readiness: miss });
    const r = await review(d, { members: ["claude", "local-qwen"] });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.skippedMembers).toEqual([{ memberId: "local-qwen", reason: "qwen3.5:27b missing: not in /api/tags" }]);
    expect(c.asks).toHaveLength(1);
  });

  it("an unparseable ordinary OLLAMA_HOST is CONFIG_INVALID, not a policy refusal", async () => {
    vi.stubEnv("OLLAMA_HOST", "ftp://x");
    try {
      const { c, d } = setup(undefined, { readiness: async () => [] });
      const r = await review(d, { members: ["claude", "local-qwen"] });
      expect(r.structuredContent.code).toBe("CONFIG_INVALID");
      expect(r.structuredContent.message).toContain("OLLAMA_HOST is not a valid Ollama address");
      expect(JSON.stringify(r)).not.toContain("ftp://x");
      expect(c.asks).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  describe("preview_council on a bound server", () => {
    const preview = async (d: McpDeps, members: string[]) => {
      const { client, close } = await connect(d);
      try { return (await client.callTool({ name: "preview_council", arguments: { members } })) as any; } finally { await close(); }
    };
    it("a local-only policy drops hosted members and checks locals privately; one failure leaves none usable", async () => {
      await writePolicy(phome, wt, { localOnly: true, noSave: false });
      const seen: unknown[] = [];
      const { d } = setup(undefined, {
        readiness: async (ids, o) => { seen.push(o.privateEndpoint); return ids.map((memberId) => ({
          memberId, tag: "t", private: true, endpoint: "http://127.0.0.1:11434", daemon: "reachable" as const, install: "unknown" as const, ready: false, reason: "Ollama cloud is not disabled",
        })); },
      });
      const res = await preview(d, ["claude", "codex", "gemini", "local-qwen"]);
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.usableMembers).toEqual([]);
      expect(res.structuredContent.policy.dropped).toEqual(["claude", "codex", "gemini"]);
      expect(seen).toEqual([{ host: "127.0.0.1", port: 11434 }]);
    });
    it("a usable review preview sits next to a blocked ask_council, with a policy only on another workspace", async () => {
      await writePolicy(phome, "/some/other/ws", { localOnly: false, noSave: false });
      const res = await preview(setup().d, ["claude"]);
      expect(res.structuredContent.targetTool).toBe("review_diff");
      expect(res.structuredContent.usableMembers).toEqual(["claude"]);
      expect(res.structuredContent.askCouncilBlocked).toBe(true);
      expect(res.structuredContent.askCouncilBlock.code).toBe("POLICY_REFUSED");
      expect(res.content[0].text.split("\n")[0]).toBe("Readiness for review_diff");
    });
    it("the same with a non-local-only policy on the bound root", async () => {
      await writePolicy(phome, wt, { localOnly: false, noSave: true });
      const res = await preview(setup().d, ["claude"]);
      expect(res.isError, res.content[0].text).toBeFalsy();
      expect(res.structuredContent).toMatchObject({ targetTool: "review_diff", usableMembers: ["claude"], askCouncilBlocked: true });
    });
    it("private skips are the failed pins; hosted members dropped by policy stay in policy.dropped only", async () => {
      await writePolicy(phome, wt, { localOnly: true, noSave: false });
      const { d } = setup(undefined, {
        readiness: async (ids) => ids.map((memberId) => ({
          memberId, tag: "t", private: true, endpoint: "http://127.0.0.1:11434", daemon: "reachable" as const, install: memberId === "local-qwen" ? "unknown" as const : "installed" as const,
          ready: memberId !== "local-qwen", ...(memberId === "local-qwen" ? { reason: "pin missing" } : {}),
        })),
      });
      const res = await preview(d, ["claude", "local-qwen", "local-gemma"]);
      expect(res.structuredContent.usableMembers).toEqual([]);
      expect(res.structuredContent.localChecks.map((c: any) => c.memberId)).toEqual(["local-qwen", "local-gemma"]);
      expect(res.structuredContent.skippedMembers.map((m: any) => m.memberId)).toEqual(["local-qwen"]);
      expect(res.structuredContent.policy.dropped).toEqual(["claude"]);
      expect(res.content[0].text).not.toContain("Hosted availability");
    });
    it("a stale binding is WORKTREE_UNAVAILABLE, not a policy failure", async () => {
      const holder = mk("council-rd-plink-");
      const link = join(holder, "link");
      symlinkSync(repo, link);
      const other = mk("council-rd-pother-");
      git(other, "init", "-q", "-b", "main");
      const { d } = setup(undefined, { worktree: { launchPath: link, root: repo } });
      rmSync(link); symlinkSync(other, link);
      const res = await preview(d, ["claude"]);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ code: "WORKTREE_UNAVAILABLE", targetTool: "review_diff", askCouncilBlocked: false });
      for (const x of [holder, other]) rmSync(x, { recursive: true, force: true });
    });
    it("an unverifiable policy is a POLICY_UNVERIFIABLE tool error", async () => {
      await writePolicy(phome, wt, { localOnly: false, noSave: false });
      for (const f of readdirSync(policyDir(phome))) writeFileSync(join(policyDir(phome), f), "{nope");
      const res = await preview(setup().d, ["claude"]);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ code: "POLICY_UNVERIFIABLE", targetTool: "review_diff", askCouncilBlocked: true });
    });
  });

  it("size cap: 24000 runs, 24001 is DIFF_TOO_LARGE with the paths hint, Git overflow too", async () => {
    const chars = (n: number) => { w("big.txt", `x\n${"y".repeat(n)}\n`); return captureDiff({ selector: "worktree", paths: ["big.txt"] }, wt, { strict: true, workspace: wt }).chars; };
    const n = 1 + (24000 - chars(1));
    expect(chars(n)).toBe(24000);
    const ok = setup();
    expect((await review(ok.d, { paths: ["big.txt"] })).isError).toBeFalsy();
    chars(n + 1);
    const big = setup();
    const r = await review(big.d, { paths: ["big.txt"] });
    expect(r.structuredContent.code).toBe("DIFF_TOO_LARGE");
    expect(r.content[0].text).toContain("scope it with the paths argument");
    none(big.c);
    w("big.txt", "x\n" + "z".repeat(9 * 1024 * 1024) + "\n");
    const ov = setup();
    expect((await review(ov.d, { paths: ["big.txt"] })).structuredContent.code).toBe("DIFF_TOO_LARGE");
    none(ov.c);
  });

  it("binary-only is NO_TEXT_HUNKS and an unknown base is CAPTURE_REFUSED", async () => {
    w("bin.dat", Buffer.from([9, 9, 0, 1]));
    const a = setup();
    expect((await review(a.d, { paths: ["bin.dat"] })).structuredContent.code).toBe("NO_TEXT_HUNKS");
    const b = setup();
    expect((await review(b.d, { selector: "base", base: "no-such-ref" })).structuredContent.code).toBe("CAPTURE_REFUSED");
    none(a.c); none(b.c);
  });
});

const blk = (s: unknown) => "```json\n" + (typeof s === "string" ? s : JSON.stringify(s)) + "\n```";

describe("review_diff results", () => {
  it("one explicit member is a solo review with grounded old and new findings", async () => {
    const { c, d } = setup(() => SOLO([OLD_FIND, { ...OLD_FIND, path: "nope.ts" }]));
    const r = await review(d);
    expect(c.asks).toHaveLength(1);
    const sc = r.structuredContent;
    expect(sc).toMatchObject({ outcome: "solo_review", saved: true, findingsStatus: "parsed", droppedCount: 1, selector: "worktree" });
    expect(sc.findings.map((f: any) => [f.id, f.side])).toEqual([[1, "new"], [2, "old"]]);
    expect(sc.soloReview.memberId).toBe("claude");
    expect(r.content[0].text).toContain("- #1 ");
    expect(c.efforts).toEqual(["medium"]);
  });

  it("a preflight-reduced single member is also solo, and names the skipped one", async () => {
    const { c, d } = setup(undefined, { notOk: ["codex"] });
    const r = await review(d, { members: ["claude", "codex"] });
    expect(c.asks).toHaveLength(1);
    expect(r.structuredContent.outcome).toBe("solo_review");
    expect(r.structuredContent.skippedMembers.map((s: any) => s.memberId)).toEqual(["codex"]);
  });

  it("malformed, empty and missing findings map to parse_error, parsed and unavailable", async () => {
    let r = await review(setup(() => `Prose.\n\n${blk("{nope")}`).d);
    expect(r.structuredContent).toMatchObject({ findingsStatus: "parse_error", findingsResultStatus: "unavailable", findings: [] });
    expect(r.content[0].text).toMatch(/Findings\nFindings unavailable \(.+\)\./);
    r = await review(setup(() => "Prose only.").d);
    expect(r.structuredContent).toMatchObject({ findingsStatus: "parse_error", findingsResultStatus: "unavailable" });
    r = await review(setup(() => `Prose.\n\n${blk({ findings: [] })}`).d);
    expect(r.structuredContent).toMatchObject({ findingsStatus: "parsed", findingsResultStatus: "empty", findings: [], droppedCount: 0 });
    expect(r.content[0].text).toContain("Findings\nNo findings reported for the captured patch.");
    expect(r.content[0].text).not.toContain("findings: none");
    const two = setup((p, id) => { if (id === "codex") throw new MemberError(id, "exit", "boom"); return `answer by ${id}`; });
    r = await review(two.d, { members: ["claude", "codex"] });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ outcome: "single_member_answer", findingsStatus: "unavailable", findingsResultStatus: "unavailable" });
    expect(r.content[0].text).toContain("Findings\nFindings unavailable.");
  });

  it("mixed and all-rejected findings keep ids and say how many were rejected", async () => {
    const off = { ...OLD_FIND, line: 99 };
    let r = await review(setup(() => SOLO([off])).d);
    expect(r.structuredContent).toMatchObject({ findingsStatus: "parsed", findingsResultStatus: "partially_rejected", droppedCount: 1 });
    expect(r.structuredContent.findings[0].id).toBe(1);
    expect(r.content[0].text.indexOf("Validation rejected 1 proposed finding.")).toBeGreaterThan(-1);
    expect(r.content[0].text.indexOf("Validation rejected 1 proposed finding.")).toBeLessThan(r.content[0].text.indexOf("- #1 "));
    r = await review(setup(() => `Prose.\n\n${blk({ findings: [off] })}`).d);
    expect(r.structuredContent).toMatchObject({ findingsResultStatus: "all_rejected", findings: [], droppedCount: 1 });
    expect(r.content[0].text).toContain("No grounded findings were retained. Validation rejected 1 proposed finding.");
    for (const f of r.structuredContent.coverage.files) expect(f.findings).toBe(0);
  });

  it("a completed FAILED or NO_VERDICT result says findings are unavailable", async () => {
    const dead = await review(setup((p, id) => { throw new MemberError(id, "exit", "boom"); }).d, { members: ["claude", "codex"] });
    expect(dead.structuredContent).toMatchObject({ code: "FAILED", findingsResultStatus: "unavailable" });
    expect(dead.content[0].text).toContain("Findings\nFindings unavailable.");
    const noChair = setup((p, id) => { if (p.includes("You are the chairman")) throw new MemberError(id, "exit", "chair boom"); return UNRANKED(p, id); });
    const r = await review(noChair.d, { members: ["claude", "codex", "gemini"] });
    expect(r.structuredContent).toMatchObject({ code: "NO_VERDICT", findingsResultStatus: "unavailable" });
    expect(r.content[0].text).toContain("Findings\nFindings unavailable.");
  });

  it("previews and refusals carry no findingsResultStatus", async () => {
    const pv = await review(setup().d, { preview: true });
    expect("findingsResultStatus" in pv.structuredContent).toBe(false);
    const big = setup();
    w("big.txt", "x\n" + "z".repeat(9 * 1024 * 1024) + "\n");
    const r = await review(big.d, { paths: ["big.txt"] });
    expect(r.structuredContent.code).toBe("DIFF_TOO_LARGE");
    expect("findingsResultStatus" in r.structuredContent).toBe(false);
  });

  it("coverage names binary and untracked omissions, capped at 20", async () => {
    w("bin.dat", Buffer.from([7, 7, 0, 1])); w("new.txt", "n\n");
    let r = await review(setup().d);
    expect(r.structuredContent.coverage.omitted).toEqual({ names: [{ path: "bin.dat", reason: "binary" }, { path: "new.txt", reason: "untracked" }], total: 2 });
    git(wt, "checkout", "--", "bin.dat"); rmSync(join(wt, "new.txt"));
    for (let i = 0; i < 25; i++) w(`n${String(i).padStart(2, "0")}.txt`, "n\n");
    r = await review(setup().d);
    expect(r.structuredContent.coverage.omitted.names).toHaveLength(20);
    expect(r.structuredContent.coverage.omitted.total).toBeGreaterThanOrEqual(25);
  });

  it("coverage says known, with findings 0 for a parsed zero and null when findings are not parsed or unavailable", async () => {
    let r = await review(setup(() => `Prose.\n\n${blk({ findings: [] })}`).d);
    expect(r.structuredContent.coverage.status).toBe("known");
    expect(r.structuredContent.coverage.files.length).toBeGreaterThan(0);
    for (const f of r.structuredContent.coverage.files) expect(f.findings).toBe(0);
    r = await review(setup(() => `Prose.\n\n${blk("{nope")}`).d);
    for (const f of r.structuredContent.coverage.files) expect(f.findings).toBeNull();
    const two = setup((p, id) => { if (id === "codex") throw new MemberError(id, "exit", "boom"); return `answer by ${id}`; });
    r = await review(two.d, { members: ["claude", "codex"] });
    expect(r.structuredContent.coverage.status).toBe("known");
    for (const f of r.structuredContent.coverage.files) expect(f.findings).toBeNull();
  });

  it("mcpCoverage of an unknown record lists up to 20 recorded untracked names and no totals", () => {
    const names = Array.from({ length: 25 }, (_, i) => `n${i}`);
    const rec = buildRunRecord(
      { runId: "r", question: "", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: null, verdict: null, errors: [] },
      {
        timestamp: "t", mode: "review", effort: "low", members: ["claude"],
        artifact: `Git diff (worktree, ccccccc..ddddddd, 1 files, +1/-0)\n\ndiff --git a/a b/a\n`,
        artifactSource: { kind: "git-diff", selector: "worktree", baseSha: "a".repeat(40), headSha: "b".repeat(40), paths: [], omitted: { untracked: names, binary: ["z"] } },
      },
    );
    const m = mcpCoverage(coverageOf(rec)!);
    expect(m).toEqual({ status: "unknown", files: null, omitted: { names: names.slice(0, 20).map((path) => ({ path, reason: "untracked" })), total: null } });
  });

  it("coverage and the saved range agree with the real diff and the PR text, whatever the names", async () => {
    w("naïve ü.ts", "a\n"); git(wt, "add", "naïve ü.ts"); git(wt, "commit", "-qm", "n");
    w("naïve ü.ts", "a\nb\n");
    w("u\n+++ bfake\n@@ -1 +1 @@", "n\n");
    const r = await review(setup().d);
    const rec = (await loadRun(r.structuredContent.runId))!;
    const range = (rec.artifactSource as any).patchRange;
    const real = git(wt, "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "-M", "--src-prefix=a/", "--dst-prefix=b/", "HEAD") + "\n";
    expect(rec.artifact!.slice(range.start, range.end)).toBe(real);
    const line = renderPrMarkdown(rec).split("\n").find((l) => l.startsWith("**Files reviewed:**"))!;
    const prPaths = line.replace("**Files reviewed:** ", "").split(/ \([^)]*\)(?:, |$)/).filter(Boolean);
    expect(r.structuredContent.coverage.files.map((f: any) => f.path)).toEqual(prPaths);
    expect(prPaths).toContain("naïve ü.ts");
    expect(prPaths.join()).not.toContain("fake");
  });

  it.skipIf(process.platform === "win32")("with numstat unavailable and the worktree edited after the patch, coverage describes the printed patch only", async () => {
    git(wt, "checkout", "--", "u.ts"); // keep the diff small: only s.ts is staged
    w("late.ts", "l\n"); w("late.bin", "text\n"); git(wt, "add", "late.ts", "late.bin"); git(wt, "commit", "-qm", "late", "--", "late.ts", "late.bin");
    rmSync(join(bin, "git"));
    const out = join(bin, "patch.out");
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh", `case " $* " in`, `*" --numstat "*) exit 1;;`,
      `*" diff "*) "${GIT}" "$@" > "${out}"; rc=$?; printf 'more\n' >> "${join(wt, "late.ts")}"; printf 'x\\0y' > "${join(wt, "late.bin")}"; /bin/cat "${out}"; exit $rc;;`,
      "esac", `exec "${GIT}" "$@"`, "",
    ].join("\n"), { mode: 0o755 });
    const r = await review(setup().d);
    expect(r.isError, JSON.stringify(r.structuredContent ?? r.content)).toBeFalsy();
    const names = r.structuredContent.coverage.files.map((f: any) => f.path);
    expect(names).toEqual(["s.ts"]);
    expect(r.structuredContent.coverage.omitted.names.map((n: any) => n.path)).not.toContain("late.bin");
    const rec = (await loadRun(r.structuredContent.runId))!;
    const range = (rec.artifactSource as any).patchRange;
    expect(rec.artifact!.slice(range.start, range.end)).toBe(readFileSync(out, "utf8"));
  });

  it("coverage counts a finding on a rename's old path", async () => {
    const body = (l2: string) => ["u0", l2, "end", ...Array.from({ length: 20 }, (_, i) => `keep ${i}`)].join("\n") + "\n";
    w("u.ts", body("old")); git(wt, "commit", "-qam", "long u");
    git(wt, "mv", "u.ts", "v.ts");
    w("v.ts", body("unstaged"));
    const r = await review(setup(() => `Prose.\n\n${blk({ findings: [OLD_FIND] })}`).d, { paths: ["u.ts", "v.ts"] });
    expect(r.structuredContent.findings.map((f: any) => f.path)).toEqual(["u.ts"]);
    expect(r.structuredContent.coverage.files).toEqual([{ path: "v.ts", findings: 1 }]);
  });

  const UNRANKED = (p: string, id: string): string => {
    if (p.includes("You are the chairman")) return `VERDICT: ship it.\n\n${CHAIR_FIND()}`;
    if (p.includes('"ranking"')) return "not json";
    return `opening by ${id}`;
  };
  it("three malformed ballots: ten asks, fallback fields, one unranked note", async () => {
    const { c, d } = setup(UNRANKED);
    const notes: string[] = [];
    const r = await review(d, { members: ["claude", "codex", "gemini"] }, { onprogress: (p) => notes.push(p.message ?? "") });
    expect(c.asks).toHaveLength(10);
    expect(r.structuredContent).toMatchObject({ rankingFallback: "no_valid_ballots", chairInputMemberIds: ["claude", "codex", "gemini"] });
    expect(r.content[0].text.split(UNRANKED_NOTE).length - 1).toBe(1);
    expect(notes.filter((m) => m === UNRANKED_NOTE)).toHaveLength(1);
  });

  it("all members failing is FAILED, a failed chair is NO_VERDICT", async () => {
    const dead = setup((p, id) => { throw new MemberError(id, "exit", "boom"); });
    let r = await review(dead.d, { members: ["claude", "codex"] });
    expect([r.isError, r.structuredContent.code]).toEqual([true, "FAILED"]);
    const noChair = setup((p, id) => { if (p.includes("You are the chairman")) throw new MemberError(id, "exit", "chair boom"); return UNRANKED(p, id); });
    r = await review(noChair.d, { members: ["claude", "codex", "gemini"] });
    expect([r.isError, r.structuredContent.code]).toEqual([true, "NO_VERDICT"]);
    const nobody = setup(undefined, { notOk: ["claude"] });
    r = await review(nobody.d);
    expect([r.isError, r.structuredContent.code]).toEqual([true, "FAILED"]);
  });

  it("saves a pinned ordinary record that CLI recheck can use; noSave, policy no-save and cancel save nothing", async () => {
    const r = await review(setup().d);
    const id = r.structuredContent.runId;
    const rec = (await loadRun(id))!;
    expect(rec.workspace).toBe(wt);
    expect(rec.artifactSource).toMatchObject({ kind: "git-diff", baseSha: r.structuredContent.baseSha, headSha: r.structuredContent.headSha });
    let out = "", err = "";
    const mc = mockMember({ id: "claude", respond: () => JSON.stringify({ results: [] }) });
    await main(["review", "--recheck", id, "--finding", "1"], {
      roster: (ids) => ids.map(() => mc), doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
      cwd: wt, policyHome: phome, out: (s) => { out += s; }, err: (s) => { err += s; },
    }, false);
    const rechecks = (await Promise.all(runFiles().map((f) => loadRun(f.slice(0, -5))))).filter((x) => x?.kind === "recheck");
    expect(rechecks, out + err).toHaveLength(1);

    rmSync(runsDir(), { recursive: true, force: true });
    await review(setup().d, { noSave: true });
    expect(existsSync(runsDir())).toBe(false);
    await writePolicy(phome, wt, { localOnly: false, noSave: true });
    const rp = await review(setup().d);
    expect(rp.structuredContent.saved).toBe(false);
    expect(existsSync(runsDir())).toBe(false);
  });

  it("a client cancellation saves nothing and frees the slot", async () => {
    const hang = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(_p, signal) { await new Promise<void>((_, rej) => signal.addEventListener("abort", () => rej(new MemberError(id, "cancelled", "aborted")))); yield ""; },
    });
    let hanging = true;
    const { d } = setup(undefined, { member: (id) => (hanging ? hang(id) : mockMember({ id, respond: () => "ok" })) });
    const { client, close } = await connect(d);
    for (let i = 0; i < 5; i++) {
      const ac = new AbortController();
      const p = client.callTool({ name: "review_diff", arguments: { members: ["claude"] } }, { signal: ac.signal }).catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
      ac.abort();
      await p;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(existsSync(runsDir())).toBe(false);
    hanging = false;
    const ok = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude"], rounds: 0 } });
    expect((ok as any).content[0].text).not.toMatch(/busy/);
    await close();
  });

  it("a save failure keeps the review and warns", async () => {
    writeFileSync(join(home, "council-rd-file"), "x");
    process.env.COUNCIL_HOME = join(home, "council-rd-file");
    const r = await review(setup().d);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.saved).toBe(false);
    expect(r.structuredContent.warnings.join("\n")).toContain("could not save run");
  });

  it("quick: solo ignores the answer cutoff, and the deadline is saved as an error", async () => {
    const slow = (id: string): CouncilMember => ({ id, name: id, async *ask() { await new Promise((r) => setTimeout(r, 200)); yield SOLO(); } });
    const a = setup(undefined, { member: slow, quickAnswerCutoffMs: 50 });
    const r = await review(a.d, { quick: true });
    expect(r.structuredContent.outcome).toBe("solo_review");
    expect(a.c.efforts).toEqual(["low"]);
    const hang = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(_p, signal) { await new Promise<void>((_, rej) => signal.addEventListener("abort", () => rej(new MemberError(id, "cancelled", "aborted")))); yield ""; },
    });
    // Capture is async and counts against the deadline: leave it room under load.
    const b = setup(undefined, { member: hang, quickDeadlineMs: 1500 });
    const e = await review(b.d, { quick: true });
    expect(e.isError).toBe(true);
    expect(e.content[0].text).toContain("deadline reached after 120s");
    expect(e.structuredContent.saved).toBe(true);
    expect(runFiles()).toHaveLength(2);
    expect(await loadRun(e.structuredContent.runId)).toBeTruthy();
  });

  it("a client cancel after the quick deadline fired still saves nothing", async () => {
    const lagging = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(_p, signal) {
        await new Promise<void>((_, rej) => signal.addEventListener("abort", () => setTimeout(() => rej(new MemberError(id, "cancelled", "aborted")), 400)));
        yield "";
      },
    });
    const { d } = setup(undefined, { member: lagging, quickDeadlineMs: 100 });
    const { client, close } = await connect(d);
    const ac = new AbortController();
    const p = client.callTool({ name: "review_diff", arguments: { members: ["claude"], quick: true } }, { signal: ac.signal }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    ac.abort();
    await p;
    await new Promise((r) => setTimeout(r, 600));
    expect(runFiles()).toEqual([]);
    await close();
  });
});

describe("review_diff oversized result", () => {
  const FIND = (i: number) => ({ path: "u.ts", line: 2, side: "new", severity: "major", title: `Finding ${i}`, evidence: "unstaged", impact: `impact ${i} ` + "é".repeat(2_000), fix: "😀".repeat(1_000) });
  const BAD = { path: "nope.ts", line: 1, side: "new", severity: "minor", title: "X", evidence: "zzz", impact: "bad" };
  const big = () => "é😀".repeat(75_000) + "\n\n" + blk({ findings: [...Array.from({ length: 200 }, (_, i) => FIND(i + 1)), BAD] });
  const TRIO = ["claude", "codex", "gemini"];
  const SIZE = 262_144;

  const check = (r: any, saveStatus: string) => {
    const sc = r.structuredContent;
    expect(r.isError).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(SIZE);
    expect(sc.saveStatus).toBe(saveStatus);
    expect(sc.saved).toBe(saveStatus === "saved");
    expect(sc.truncation.findingsOmitted).toBeGreaterThan(0);
    expect(sc.truncation.findingsReturned).toBe(sc.findings.length);
    expect(sc.findingsResultStatus).toBe("partially_rejected");
    const text = r.content[0].text;
    expect(text.startsWith("Partial review result")).toBe(true);
    expect(text).toContain("Validation rejected 1 proposed finding.");
    const t = sc.truncation;
    expect(text).toContain(`Showing ${t.findingsReturned} of ${t.findingsTotal} grounded findings. ${t.findingsOmitted} omitted. ${t.findingsClipped} shown with clipped fields.`);
    expect(text).toContain(sc.recovery);
    expect(sc).not.toHaveProperty("truncation.usage");
    expect(sc).not.toHaveProperty("usage");
    return sc;
  };

  it("solo, saved: a bounded summary, with the full review in the saved record", async () => {
    const a = setup(big);
    const r = await review(a.d);
    const sc = check(r, "saved");
    expect(sc.recovery).toContain(`council log ${sc.runId}`);
    expect(sc.outcome).toBe("solo_review");
    expect(a.c.asks).toHaveLength(1);
    const rec = await loadRun(sc.runId);
    expect(rec!.transcript.findings!.items).toHaveLength(sc.truncation.findingsTotal);
    expect(rec!.transcript.soloReview!.text.length).toBeGreaterThan(100_000);
    expect(sc.findings[0].id).toBe(1);
  });

  it("chair: same summary and no extra call", async () => {
    const small = setup(() => SOLO());
    await review(small.d, { members: TRIO });
    const a = setup(big);
    const r = await review(a.d, { members: TRIO });
    const sc = check(r, "saved");
    expect(sc.outcome).toBe("council_verdict");
    expect(a.c.asks).toHaveLength(small.c.asks.length);
    const rec = await loadRun(sc.runId);
    expect(rec!.transcript.findings!.items).toHaveLength(sc.truncation.findingsTotal);
    expect(rec!.transcript.verdict!.length).toBeGreaterThan(100_000);
  });

  it("noSave and a noSave policy: summary says saving was disabled and nothing is written", async () => {
    const n = setup(big);
    let r = await review(n.d, { noSave: true });
    expect(n.c.asks).toHaveLength(1);
    let sc = check(r, "no_save");
    expect(sc.recovery).toContain("Saving was disabled.");
    expect(sc.findings.length).toBeGreaterThan(0);
    expect(existsSync(runsDir())).toBe(false);
    await writePolicy(phome, wt, { localOnly: false, noSave: true });
    const p = setup(big);
    r = await review(p.d);
    expect(p.c.asks).toHaveLength(1);
    sc = check(r, "no_save");
    expect(sc.recovery).toContain("Saving was disabled.");
    expect(existsSync(runsDir())).toBe(false);
  });

  it("a failed save: says so, leaks no raw error, still returns findings", async () => {
    writeFileSync(join(home, "council-rd-file"), "x");
    process.env.COUNCIL_HOME = join(home, "council-rd-file");
    const f = setup(big);
    const r = await review(f.d);
    expect(f.c.asks).toHaveLength(1);
    const sc = check(r, "save_failed");
    expect(sc.recovery).toContain("could not be saved");
    expect(sc.findings.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain("could not save run");
  });

  it("an under-cap review is still the full result", async () => {
    const r = await review(setup().d);
    expect(r.structuredContent.usage).toBeTruthy();
    expect(r.structuredContent).not.toHaveProperty("truncation");
  });
});

describe("review_diff includeUntracked", () => {
  const NEW_FIND = { path: "src/new.ts", line: 2, side: "new", severity: "major", title: "N", evidence: "const m = 2;", impact: "bad" };
  const reply = (...f: unknown[]) => () => `Prose review.\n\n${blk({ findings: f })}`;
  const indexFile = () => readFileSync(join(repo, ".git", "worktrees", "wt", "index"));
  const sha = () => createHash("sha256").update(indexFile()).digest("hex");
  beforeEach(() => { mkdirSync(join(wt, "src")); w("src/new.ts", "const n = 1;\nconst m = 2;\n"); });
  const refused = async (args: Record<string, unknown>, code: string) => {
    const { c, d } = setup();
    const before = sha();
    const r = await review(d, { includeUntracked: true, ...args });
    expect(r.isError, JSON.stringify(args)).toBe(true);
    expect(r.structuredContent.code, JSON.stringify(args)).toBe(code);
    none(c);
    expect(runFiles()).toEqual([]);
    expect(sha()).toBe(before);
  };

  it("grounds a new-side finding, drops an old-side citation, and counts the file once in coverage", async () => {
    const before = sha();
    const { c, d } = setup(reply(NEW_FIND, { ...NEW_FIND, side: "old" }));
    const r = await review(d, { includeUntracked: true, paths: ["src/new.ts"] });
    expect(r.isError).toBeFalsy();
    const sc = r.structuredContent;
    expect(c.asks).toHaveLength(1);
    expect(sc.findings.map((f: any) => [f.path, f.side])).toEqual([["src/new.ts", "new"]]);
    expect(sc.droppedCount).toBe(1);
    expect(sc.coverage.files).toEqual([{ path: "src/new.ts", findings: 1 }]);
    expect(sc.coverage.omitted.names.map((n: any) => n.path)).not.toContain("src/new.ts");
    expect((await loadRun(sc.runId))!.artifactSource).toMatchObject({ includeUntracked: true, untrackedAdded: ["src/new.ts"] });
    expect(sha()).toBe(before);
  });

  it("mixed tracked + untracked + context keeps the exact patch slice", async () => {
    const r = await review(setup(reply()).d, { includeUntracked: true, paths: ["src/new.ts", "u.ts"], contextFiles: ["a.ts"] });
    expect(r.isError).toBeFalsy();
    const rec = (await loadRun(r.structuredContent.runId))!;
    const range = (rec.artifactSource as { patchRange: { start: number; end: number } }).patchRange;
    const gitPatch = git(wt, "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--", "u.ts") + "\n";
    expect(rec.artifact!.slice(range.start, range.end)).toBe(gitPatch + renderAddition("src/new.ts", "const n = 1;\nconst m = 2;\n"));
  });

  it("refuses bad input with INVALID_INPUT, silently", async () => {
    await refused({ paths: undefined }, "INVALID_INPUT");
    await refused({ paths: ["src/new.ts"], selector: "staged" }, "INVALID_INPUT");
    await refused({ paths: ["src/new.ts"], selector: "base", base: "main" }, "INVALID_INPUT");
    await refused({ paths: ["a", "a"] }, "INVALID_INPUT");
    await refused({ paths: ["src/.git/x"] }, "INVALID_INPUT");
  });

  it("ignored, binary and symlink files are CAPTURE_REFUSED, over-size is DIFF_TOO_LARGE, a lone empty file is NO_TEXT_HUNKS", async () => {
    w(".gitignore", "ignored.log\n"); git(wt, "add", ".gitignore"); git(wt, "commit", "-qm", "ig");
    w("ignored.log", "i\n"); w("nul.bin", Buffer.from([0x61, 0, 0x62])); w("huge.txt", "x".repeat(72_001)); w("empty.txt", "");
    symlinkSync(join(wt, "u.ts"), join(wt, "link.ts"));
    await refused({ paths: ["ignored.log"] }, "CAPTURE_REFUSED");
    await refused({ paths: ["nul.bin"] }, "CAPTURE_REFUSED");
    await refused({ paths: ["link.ts"] }, "CAPTURE_REFUSED");
    await refused({ paths: ["huge.txt"] }, "DIFF_TOO_LARGE");
    await refused({ paths: ["empty.txt"] }, "NO_TEXT_HUNKS");
  });

  it("a cancelled request makes no generation call and saves nothing", async () => {
    const { c, d } = setup();
    const { client, close } = await connect(d);
    const ac = new AbortController();
    const p = client.callTool({ name: "review_diff", arguments: { members: ["claude"], includeUntracked: true, paths: ["src/new.ts"] } }, { signal: ac.signal }).catch((e) => e);
    ac.abort();
    await p;
    await close();
    expect(c.asks).toEqual([]);
    expect(runFiles()).toEqual([]);
  });

  it("without includeUntracked a named untracked file is omitted, not reviewed", async () => {
    const r = await review(setup(reply()).d, { paths: ["src/new.ts", "u.ts"] });
    expect(r.structuredContent.coverage.files.map((f: any) => f.path)).toEqual(["u.ts"]);
    expect(r.structuredContent.coverage.omitted.names).toEqual([{ path: "src/new.ts", reason: "untracked" }]);
  });
});

describe("review_diff slots and stdio", () => {
  it("shares four slots with ask_council, frees them after refusals, and recovers", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { c, d } = setup();
    let entered = 0;
    const gated: McpDeps = { ...d, doctor: async (ids) => { entered++; await gate; return ids.map((memberId) => ({ memberId, ok: true })); } };
    const { client, close } = await connect(gated);
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<any>;
    const inflight = [
      call("ask_council", { question: "q", members: ["claude"], rounds: 0 }), call("ask_council", { question: "q", members: ["claude"], rounds: 0 }),
      call("review_diff", { members: ["claude"] }), call("review_diff", { members: ["claude"] }),
    ];
    while (entered < 4) await new Promise((r) => setTimeout(r, 20));
    expect((await call("review_diff", { members: ["claude"] })).structuredContent.code).toBe("BUSY");
    expect((await call("ask_council", { question: "q", members: ["claude"] })).content[0].text).toMatch(/council busy/);
    release();
    const done = await Promise.all(inflight);
    expect(done.every((r) => !r.isError)).toBe(true);
    for (let i = 0; i < 6; i++) expect((await call("review_diff", { selector: "base", base: "no-such-ref" })).structuredContent.code).toBe("CAPTURE_REFUSED");
    expect((await call("review_diff", { members: ["claude"] })).isError).toBeFalsy();
    expect(c.asks.length).toBeGreaterThan(0);
    await close();
  });

  it("a blocked Git capture neither stalls a busy reply nor survives cancellation", async () => {
    rmSync(join(bin, "git"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" diff "*) exec /bin/sleep 20;; esac\nexec "${GIT}" "$@"\n`, { mode: 0o755 });
    const { c, d } = setup();
    const { client, close } = await connect(d);
    const acs = Array.from({ length: 4 }, () => new AbortController());
    const blocked = acs.map((ac) => client.callTool({ name: "review_diff", arguments: { members: ["claude"] } }, { signal: ac.signal }).catch(() => "aborted"));
    await new Promise((r) => setTimeout(r, 500));
    const t0 = Date.now();
    const busy: any = await client.callTool({ name: "review_diff", arguments: { members: ["claude"] } });
    expect(busy.structuredContent.code).toBe("BUSY");
    expect(Date.now() - t0).toBeLessThan(1000);
    const t1 = Date.now();
    acs.forEach((ac) => ac.abort());
    expect(await Promise.all(blocked)).toEqual(["aborted", "aborted", "aborted", "aborted"]);
    expect(Date.now() - t1).toBeLessThan(1000);
    await new Promise((r) => setTimeout(r, 200));
    rmSync(join(bin, "git")); symlinkSync(GIT, join(bin, "git"));
    const ok: any = await client.callTool({ name: "review_diff", arguments: { members: ["claude"] } });
    expect(ok.isError).toBeFalsy();
    expect(c.asks).toHaveLength(1);
    await close();
  });

  it("a full run never writes to stdout", async () => {
    const out = vi.spyOn(process.stdout, "write");
    const log = vi.spyOn(console, "log");
    const r = await review(setup().d);
    expect(r.isError).toBeFalsy();
    expect(out).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("see it run: a missing --worktree dir exits 2 with a stderr message and empty stdout (real git on PATH)", async () => {
    const h = createHarness();
    try {
      const r = await h.run(["mcp", "--worktree", "/nonexistent-dir"], { cwd: tmpdir(), path: bin, env: { HOME: home } });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--worktree");
      expect(r.stdout).toBe("");
    } finally { h.cleanup(); }
  });
});

describe("hung worktree probes", () => {
  const targets = [["inside", "git rev-parse --is-inside-work-tree timed out after 300ms", "WORKTREE_UNAVAILABLE"],
    ["top1", "git rev-parse --show-toplevel timed out after 300ms", "WORKTREE_UNAVAILABLE"],
    ["top2", "git rev-parse --show-toplevel timed out after 300ms", "POLICY_UNVERIFIABLE"]] as const;
  const waitPid = async () => { for (let i = 0; i < 40 && !existsSync(join(bin, "pid")); i++) await sleep(50); return hungPid(); };

  for (const [target, timeoutText, timeoutCode] of targets) {
    it(`${target}: preview completes meanwhile; cancel, deadline and timeout kill the child and spend nothing`, async () => {
      stubGit();
      // preview_council stays responsive while the probe is blocked
      setHang(target);
      const p = setup();
      const { client, close } = await connect(p.d);
      const ac0 = new AbortController();
      const blocked = client.callTool({ name: "review_diff", arguments: { members: ["claude"] } }, { signal: ac0.signal }).catch(() => {});
      await waitPid();
      const t0 = Date.now();
      // A bound preview now revalidates like review_diff, so responsiveness is checked on an unbound server.
      const unbound = await connect({ ...p.d, worktree: undefined });
      const pv: any = await unbound.client.callTool({ name: "preview_council", arguments: { members: ["claude"] } });
      await unbound.close();
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(pv.structuredContent.usableMembers).toEqual(["claude"]);
      ac0.abort(); await blocked; await close();

      // client cancel
      setHang(target);
      const a = setup();
      const ac = new AbortController();
      const cancelled = review(a.d, {}, { signal: ac.signal }).catch((e) => e);
      const pid = await waitPid();
      ac.abort();
      expect(await cancelled).toBeInstanceOf(Error);
      await sleep(150);
      expect(alive(pid)).toBe(false);
      none(a.c); expect(existsSync(runsDir())).toBe(false);

      // quick deadline
      setHang(target);
      const b = setup(undefined, { quickDeadlineMs: 300 });
      const dl = await review(b.d, { quick: true });
      expect(dl.structuredContent.code).toBe("FAILED");
      expect(dl.content[0].text).toContain("deadline reached after 120s");
      await sleep(150);
      expect(alive(hungPid())).toBe(false);
      none(b.c); expect(existsSync(runsDir())).toBe(false);

      // probe timeout
      setHang(target);
      const c = setup(undefined, { probeTimeoutMs: 300 });
      const to = await review(c.d, {});
      expect(to.structuredContent.code).toBe(timeoutCode);
      expect(to.content[0].text).toContain(timeoutText);
      await sleep(150);
      expect(alive(hungPid())).toBe(false);
      none(c.c); expect(existsSync(runsDir())).toBe(false);
    });
  }

  it("slots recover: five hang-and-cancel calls, then a normal review succeeds", async () => {
    stubGit(); setHang("inside");
    const { c, d } = setup();
    const { client, close } = await connect(d);
    for (let i = 0; i < 5; i++) {
      const ac = new AbortController();
      const p = client.callTool({ name: "review_diff", arguments: { members: ["claude"] } }, { signal: ac.signal }).catch(() => {});
      await waitPid(); ac.abort(); await p; await sleep(100);
      rmSync(join(bin, "pid"), { force: true });
    }
    setHang("");
    const ok: any = await client.callTool({ name: "review_diff", arguments: { members: ["claude"] } });
    expect(ok.isError).toBeFalsy();
    expect(c.asks.length).toBeGreaterThan(0);
    await close();
  });

  it("see it run: a hung --show-toplevel times out at 5000ms while preview completes", async () => {
    stubGit(); setHang("top");
    const { c, d } = setup();
    const { client, close } = await connect(d);
    const t0 = Date.now();
    const rv = client.callTool({ name: "review_diff", arguments: { members: ["claude"] } }).then((r) => ({ r, at: Date.now() - t0 }));
    await sleep(200);
    const unbound = await connect({ ...d, worktree: undefined });
    const pv: any = await unbound.client.callTool({ name: "preview_council", arguments: { members: ["claude"] } });
    await unbound.close();
    const pvAt = Date.now() - t0;
    const { r, at } = await rv;
    expect(pv.structuredContent.usableMembers).toEqual(["claude"]);
    expect(pvAt).toBeLessThan(at);
    expect((r as any).structuredContent.code).toBe("WORKTREE_UNAVAILABLE");
    expect((r as any).content[0].text).toContain("timed out after 5000ms");
    expect(c.asks).toEqual([]);
    expect([c.roster, c.verify]).toEqual([0, 0]);
    await close();
  }, 15_000);
});

describe("hunkless review_diff", () => {
  const BLOCKER = { code: "NO_TEXT_HUNKS", message: "the diff has no reviewable text hunks" };
  const none5 = (c: C, saves: number) => { expect([c.doctor, c.roster, c.verify, c.lroster, c.asks.length, saves]).toEqual([0, 0, 0, 0, 0, 0]); };
  const cases: Array<[string, () => void, Record<string, unknown>]> = [
    ["a binary-only patch", () => { git(wt, "reset", "-q", "--hard", "HEAD"); w("bin2.dat", Buffer.from([0, 9, 9])); git(wt, "add", "bin2.dat"); }, {}],
    ["a lone empty untracked file", () => { git(wt, "reset", "-q", "--hard", "HEAD"); w("e.txt", ""); }, { includeUntracked: true, paths: ["e.txt"] }],
  ];
  for (const [name, setupFiles, extra] of cases) {
    it(`${name}: blocked preview and an isError run, with no probe, roster, ask or save`, async () => {
      setupFiles();
      let saves = 0;
      const { c, d } = setup(undefined, { save: async () => { saves++; } });
      const pv = await review(d, { ...extra, preview: true });
      expect(pv.isError).toBeFalsy();
      expect(pv.structuredContent).toMatchObject({ status: "blocked", fingerprint: null });
      expect(pv.structuredContent.blockers).toEqual([BLOCKER]);
      const run = await review(d, extra);
      expect(run.isError).toBe(true);
      expect(run.structuredContent).toEqual(BLOCKER);
      expect(run.content[0].text).toBe(`NO_TEXT_HUNKS: ${BLOCKER.message}`);
      none5(c, saves);
    });
  }
});

describe("review_diff rounds and deadline", () => {
  const THREE = ["claude", "codex", "gemini"];
  const CHAIR = "## Verdict\nfine\n\n## Points of contention\nnone\n\n## Dissent\nNone.";
  const kindOf = (p: string) => p.includes("You are the chairman") ? "chair" : p.includes('"ranking"') ? "ballot" : p.includes('"rebuttal"') ? "debate" : "opening";
  const reply = (id: string, p: string): string => {
    const k = kindOf(p);
    if (k === "chair") return CHAIR;
    if (k === "ballot") {
      const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
      return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
    }
    return `opening by ${id}`;
  };

  it("refuses a bad rounds or deadline with INVALID_INPUT before any preparation", async () => {
    for (const bad of [{ rounds: "2" }, { rounds: 6 }, { rounds: 1.5 }, { deadline: "30" }, { deadline: 9 }, { deadline: 3601 }, { deadline: 10.5 }]) {
      const { c, d } = setup();
      const r = await review(d, bad);
      expect(r.structuredContent.code, JSON.stringify(bad)).toBe("INVALID_INPUT");
      none(c);
    }
    for (const ok of [10, 3600]) {
      const r = await review(setup(() => SOLO()).d, { deadline: ok, preview: true });
      expect(r.isError, String(ok)).toBeFalsy();
    }
  });

  it("rounds 0 with three usable members still ranks: 3 openings, 3 ballots, 1 chair", async () => {
    const calls: string[] = [];
    const { d } = setup((p, id) => { calls.push(kindOf(p)); return reply(id, p); });
    const r = await review(d, { members: THREE, rounds: 0 });
    expect(r.isError).toBeFalsy();
    expect(calls).toHaveLength(7);
    expect(calls.filter((k) => k === "ballot")).toHaveLength(3);
    expect(calls).not.toContain("debate");
  });

  /** Three-or-fewer stubs; the first `kind` call of `victim` waits for `release`, and it ignores aborts (a held call). */
  function stalled(kind: string, victim: string) {
    const asked: string[] = [];
    let started = false, aborted = false;
    let release!: (r: () => string) => void;
    const gate = new Promise<() => string>((r) => { release = r; });
    const member = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(p: string, signal: AbortSignal) {
        const k = kindOf(p);
        asked.push(k);
        if (k === kind && id === victim && !started) {
          started = true;
          signal.addEventListener("abort", () => { aborted = true; });
          yield (await gate)();
          return;
        }
        yield id === "claude" && k === "opening" && kind === "solo" ? SOLO() : reply(id, p);
      },
    });
    return { asked, member, release, isStarted: () => started, wasAborted: () => aborted };
  }
  const flush = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
  async function waitStarted(st: { isStarted(): boolean }) {
    const until = performance.now() + 8000; // real clock: a test may fake Date
    while (!st.isStarted()) { if (performance.now() > until) throw new Error("the held call never started"); await new Promise((r) => setImmediate(r)); }
    await flush();
  }

  it("quick with deadline 40: saved deadlineSec 40, the answer cutoff leaves defaultChairReserveSec(40)", async () => {
    expect(defaultChairReserveSec(40)).toBe(10);
    const st = stalled("opening", "gemini");
    const { d } = setup(undefined, { member: st.member, probeTimeoutMs: 600_000 });
    const { client, close } = await connect(d);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const p = client.callTool({ name: "review_diff", arguments: { members: THREE, quick: true, deadline: 40 } });
      await waitStarted(st);
      vi.advanceTimersByTime(29_000);
      await flush();
      expect(st.wasAborted(), "not cut before 30 s").toBe(false);
      vi.advanceTimersByTime(1_000);
      await flush();
      expect(st.wasAborted()).toBe(true);
      st.release(() => "late");
      const r: any = await p;
      expect(r.isError).toBeFalsy();
      const rec = await loadRun(r.structuredContent.runId);
      expect(rec!.deadlineSec).toBe(40);
      expect(rec!.transcript.cutoffMembers).toEqual(["gemini"]);
    } finally { vi.useRealTimers(); await close(); }
  });

  const heldCases: Array<[string, string, string, string[], () => string]> = [
    ["a solo opening", "opening", "claude", ["claude"], () => SOLO()],
    ["a full-review opening", "opening", "gemini", THREE, () => "LATE OPENING"],
    ["a first ballot", "ballot", "codex", THREE, () => { throw new MemberError("codex", "exit", "late boom"); }],
    ["a first chair attempt", "chair", "claude", THREE, () => { throw new MemberError("claude", "exit", "late boom"); }],
  ];
  for (const [label, kind, victim, members, late] of heldCases) {
    it(`deadline 10 with ${label} held past it: no later stage, no retry or fallback, the slot is freed`, async () => {
      const st = stalled(kind, victim);
      const { d } = setup(undefined, { member: st.member, probeTimeoutMs: 600_000 });
      const { client, close } = await connect(d);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const p = client.callTool({ name: "review_diff", arguments: { members, deadline: 10, rounds: 0 } });
        await waitStarted(st);
        expect(st.wasAborted(), "no cutoff before the deadline").toBe(false);
        vi.advanceTimersByTime(10_000);
        st.release(late);
        const r: any = await p;
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain("deadline reached after 10s");
        expect(JSON.stringify(r)).not.toContain("LATE OPENING");
        const n = (k: string) => st.asked.filter((x) => x === k).length;
        if (kind === "opening") expect([n("ballot"), n("debate"), n("chair")]).toEqual([0, 0, 0]);
        if (kind === "ballot") expect([n("ballot"), n("debate"), n("chair")]).toEqual([3, 0, 0]);
        if (kind === "chair") expect(n("chair")).toBe(1);
        expect(runFiles()).toHaveLength(1);
        const rec = JSON.parse(readFileSync(join(runsDir(), runFiles()[0]), "utf8"));
        expect(rec.deadlineSec).toBe(10);
        expect(JSON.stringify(rec.transcript.answers)).not.toContain("LATE OPENING");
        vi.useRealTimers();
        const again: any = await client.callTool({ name: "review_diff", arguments: { members: ["claude"], preview: true } });
        expect(again.structuredContent?.code).not.toBe("BUSY");
      } finally { vi.useRealTimers(); await close(); }
    });
  }

  it("a deadline timer that has not run yet still stops the next dispatch", async () => {
    // Fake setTimeout: the wall timer never fires on its own, as when the event loop is busy past the deadline.
    const asked: string[] = [];
    let t0 = 0;
    const member = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(p: string) {
        const k = kindOf(p);
        asked.push(k);
        if (k === "opening" && id === "gemini") while (performance.now() - t0 < 1_500) await new Promise((r) => setImmediate(r));
        yield reply(id, p);
      },
    });
    const { d } = setup(undefined, { member, probeTimeoutMs: 600_000, quickDeadlineMs: 1_000 });
    const { client, close } = await connect(d);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      t0 = performance.now();
      const r: any = await client.callTool({ name: "review_diff", arguments: { members: THREE, quick: true } });
      expect(asked.filter((k) => k === "opening")).toHaveLength(3);
      expect(asked).not.toContain("chair");
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("deadline reached after 120s");
      expect(runFiles()).toHaveLength(1);
    } finally { vi.useRealTimers(); await close(); }
  });

  it("a client cancel after the deadline fired saves nothing", async () => {
    const st = stalled("opening", "gemini");
    const { d } = setup(undefined, { member: st.member, probeTimeoutMs: 600_000 });
    const { client, close } = await connect(d);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const ac = new AbortController();
      const p = client.callTool({ name: "review_diff", arguments: { members: THREE, deadline: 10 } }, { signal: ac.signal }).catch(() => {});
      await waitStarted(st);
      vi.advanceTimersByTime(10_000);
      ac.abort();
      st.release(() => "late");
      await p;
      await flush();
      expect(runFiles()).toEqual([]);
    } finally { vi.useRealTimers(); await close(); }
  });

  it("expiry during preparation (a stalled probe) dispatches and saves nothing", async () => {
    stubGit(); setHang("inside");
    const { c, d } = setup(undefined, { probeTimeoutMs: 600_000 });
    const { client, close } = await connect(d);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const p = client.callTool({ name: "review_diff", arguments: { members: THREE, deadline: 10 } });
      const until = Date.now() + 8000;
      while (!existsSync(join(bin, "pid"))) { if (Date.now() > until) throw new Error("probe never started"); await new Promise((r) => setImmediate(r)); }
      vi.advanceTimersByTime(10_000);
      const r: any = await p;
      expect(r.structuredContent.code).toBe("FAILED");
      expect(r.content[0].text).toContain("deadline reached after 10s");
      none(c);
      expect(existsSync(runsDir())).toBe(false);
    } finally { vi.useRealTimers(); await close(); }
  });
});
