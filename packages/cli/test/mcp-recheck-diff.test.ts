import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { CouncilMember, loadRun, makeRunId, MemberError, mockMember, saveRun, writePolicy } from "@council/engine";
import { buildMcpServer, McpDeps } from "../src/mcp.js";
import { main } from "../src/main.js";
import { RunDeps } from "../src/run.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const git = (cwd: string, ...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();

let repo: string, wt: string, bin: string, home: string, phome: string, other: string;
let savedPath: string | undefined, savedHome: string | undefined;
const w = (f: string, c: string | Buffer, dir = wt) => writeFileSync(join(dir, f), c);
const runFiles = () => { try { return readdirSync(join(home, "runs")).filter((f) => f.endsWith(".json")); } catch { return []; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  repo = mk("council-rc-repo-"); bin = mk("council-rc-bin-"); home = mk("council-rc-home-"); phome = mk("council-rc-ph-"); other = mk("council-rc-other-");
  wt = join(mk("council-rc-wtp-"), "wt");
  symlinkSync(GIT, join(bin, "git"));
  git(repo, "init", "-q", "-b", "main");
  w("u.ts", "u0\nold\nend\n", repo);
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  wt = realpathSync(wt);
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
  for (const d of [repo, bin, home, phome, other, join(wt, "..")]) rmSync(d, { recursive: true, force: true });
});

const FIND = (path: string, line: number, evidence: string) =>
  "```json\n" + JSON.stringify({ findings: [{ path, line, side: "new", severity: "major", title: "T", evidence, impact: "bad" }] }) + "\n```";
const reviewReply = (path = "u.ts", line = 2, evidence = "unstaged") => `Prose review.\n\n${FIND(path, line, evidence)}`;
const rr = (rows: Array<{ id: number; status: string; line?: number; quote?: string }>) =>
  JSON.stringify({ results: rows.map((r) => ({ reason: "because", line: null, quote: null, ...r })) });
const FIXED = rr([{ id: 1, status: "resolved", line: 2, quote: "fixed" }]);

interface C { doctor: number; readiness: number; roster: number; verify: number; lroster: number; asks: string[] }
function setup(respond: (p: string) => string = () => FIXED, over: Partial<McpDeps> & { member?: (id: string) => CouncilMember; notReady?: boolean } = {}) {
  const c: C = { doctor: 0, readiness: 0, roster: 0, verify: 0, lroster: 0, asks: [] };
  const { member, notReady, ...rest } = over;
  const make = (id: string) => member?.(id) ?? mockMember({ id, respond: (p) => { c.asks.push(p); return respond(p); } });
  const d: McpDeps = {
    roster: (ids) => { c.roster++; return ids.map(make); },
    doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
    readiness: async (ids) => { c.readiness++; return ids.map((memberId) => ({ memberId, tag: "qwen:1", private: false, endpoint: "http://127.0.0.1:11434", daemon: "reachable" as const, install: notReady ? "missing" as const : "installed" as const, ready: !notReady, ...(notReady ? { reason: "not pulled" } : {}) })); },
    save: async () => {}, policyHome: phome, worktree: { launchPath: wt, root: wt },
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
async function call(d: McpDeps, name: string, args: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<any> {
  const { client, close } = await connect(d);
  try { return await client.callTool({ name, arguments: args }, opts); } finally { await close(); }
}
const recheck = (d: McpDeps, args: Record<string, unknown>) => call(d, "recheck_diff", args);
/** A saved parent review of the worktree through review_diff itself. */
async function seed(args: Record<string, unknown> = {}, reply = reviewReply()): Promise<string> {
  const r = await call(setup(() => reply).d, "review_diff", { members: ["claude"], ...args });
  expect(r.isError).toBeFalsy();
  expect(r.structuredContent.saved).toBe(true);
  return r.structuredContent.runId;
}
const rewrite = (id: string, edit: (j: any) => void) => {
  const f = join(home, "runs", `${id}.json`);
  const j = JSON.parse(readFileSync(f, "utf8"));
  edit(j);
  writeFileSync(f, JSON.stringify(j));
};
const none = (c: C) => expect([c.doctor, c.readiness, c.roster, c.verify, c.lroster, c.asks.length]).toEqual([0, 0, 0, 0, 0, 0]);
const fix = () => w("u.ts", "u0\nfixed\nend\n");

describe("recheck_diff", () => {
  it("see it run: a fixed finding is resolved, saved as a recheck child; unbound servers do not list it", async () => {
    const id = await seed();
    fix();
    const { c, d } = setup();
    const r = await recheck(d, { runId: id, findings: "all" });
    expect(r.isError).toBeFalsy();
    const sc = r.structuredContent;
    expect(sc.rows).toHaveLength(1);
    expect(sc.rows[0]).toMatchObject({ id: 1, status: "resolved", cite: { path: "u.ts", line: 2, text: "fixed" } });
    expect(sc).toMatchObject({ saved: true, parentRunId: id, member: "claude" });
    expect(c.asks).toHaveLength(1);
    const child = await loadRun(sc.runId);
    expect(child).toMatchObject({ kind: "recheck", parentRunId: id });
    const unbound = await connect(setup(undefined, { worktree: undefined }).d);
    expect((await unbound.client.listTools()).tools.map((t) => t.name)).not.toContain("recheck_diff");
    await unbound.close();
  });

  const cliRows = async (id: string, reply: string) => {
    let o = "";
    const deps: RunDeps = {
      roster: (ids) => ids.map((mid) => mockMember({ id: mid, respond: () => reply })),
      doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
      cwd: wt, policyHome: phome, out: (s) => { o += s + "\n"; }, err: () => {},
    };
    expect(await main(["review", "--recheck", id, "--finding", "all", "--json", "--no-save"], deps, false)).toBe(0);
    return JSON.parse(o);
  };

  it("parity: the CLI and MCP give the same rows for a tracked fix", async () => {
    const id = await seed();
    fix();
    const cli = await cliRows(id, FIXED);
    const sc = (await recheck(setup().d, { runId: id, findings: "all", noSave: true })).structuredContent;
    expect(sc.rows).toEqual(cli.rows);
    expect([sc.baseSha, sc.headSha]).toEqual([cli.baseSha, cli.headSha]);
  });

  it("parity: an untracked addition gives the same rows before and after git add", async () => {
    mkdirSync(join(wt, "src")); w("src/new.ts", "n1\nn2\n");
    const id = await seed({ includeUntracked: true, paths: ["src/new.ts"] }, reviewReply("src/new.ts", 1, "n1"));
    const reply = rr([{ id: 1, status: "resolved", line: 1, quote: "n1" }]);
    for (const staged of [false, true]) {
      if (staged) git(wt, "add", "src/new.ts");
      const cli = await cliRows(id, reply);
      const sc = (await recheck(setup(() => reply).d, { runId: id, findings: "all", noSave: true })).structuredContent;
      expect(sc.rows[0]).toMatchObject({ status: "resolved", cite: { path: "src/new.ts", line: 1 } });
      expect(sc.rows).toEqual(cli.rows);
    }
  });

  it("refuses foreign or missing parents with PARENT_NOT_FOUND and zero calls", async () => {
    const id = await seed();
    const cases: Array<[string, string, (j: any) => void]> = [
      ["missing", makeRunId(), () => {}],
      ["no workspace", id, (j) => { delete j.workspace; }],
      ["sibling worktree", id, (j) => { j.workspace = repo; }],
      ["other repo", id, (j) => { j.workspace = other; }],
    ];
    for (const [name, rid, edit] of cases) {
      rewrite(id, (j) => { j.workspace = wt; edit(j); });
      const { c, d } = setup();
      const before = runFiles().length;
      const r = await recheck(d, { runId: rid, findings: "all" });
      expect(r.structuredContent.code, name).toBe("PARENT_NOT_FOUND");
      none(c);
      expect(runFiles().length).toBe(before);
    }
  });

  it("COVERAGE_UNKNOWN and INVALID_PARENT spend nothing", async () => {
    const id = await seed();
    rewrite(id, (j) => { delete j.artifactSource.patchRange; j.artifactSource.baseSha = "c".repeat(40); j.artifact = `Git diff (worktree, ddddddd..eeeeeee, 2 files, +3/-0)\n\n${j.artifact}`; });
    let s = setup();
    expect((await recheck(s.d, { runId: id, findings: "all" })).structuredContent.code).toBe("COVERAGE_UNKNOWN");
    none(s.c);
    const ask = await seed();
    rewrite(ask, (j) => { j.mode = "ask"; });
    const nof = await seed();
    rewrite(nof, (j) => { j.transcript.findings = { items: [], dropped: [] }; });
    const p2 = await seed();
    fix();
    const child = (await recheck(setup().d, { runId: p2, findings: "all" })).structuredContent.runId;
    for (const rid of [ask, nof, child]) {
      s = setup();
      expect((await recheck(s.d, { runId: rid, findings: "all" })).structuredContent.code, rid).toBe("INVALID_PARENT");
      none(s.c);
    }
  });

  it("a parent without a transcript or a findings array is INVALID_PARENT, not a crash", async () => {
    for (const edit of [(j: any) => { delete j.transcript; }, (j: any) => { j.transcript.findings = { items: "x", dropped: [] }; }]) {
      const id = await seed();
      rewrite(id, edit);
      const s = setup();
      expect((await recheck(s.d, { runId: id, findings: "all" })).structuredContent.code).toBe("INVALID_PARENT");
      none(s.c);
    }
  });

  it("a failed version probe is FAILED with the member id but without the probe's output", async () => {
    const id = await seed();
    fix();
    const s = setup(undefined, { doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: "SECRET provider stderr" })) });
    const r = await recheck(s.d, { runId: id, findings: "all" });
    expect(r.structuredContent.code).toBe("FAILED");
    expect(r.structuredContent.message).toContain("claude");
    expect(JSON.stringify(r)).not.toContain("SECRET");
    expect(s.c.asks).toHaveLength(0);
  });

  it("a readiness check that ends past the deadline makes no call", async () => {
    const id = await seed();
    fix();
    const before = runFiles().length;
    // Blocks the loop past the deadline, so the check returns before the deadline timer can fire.
    const slow = async (ids: string[]) => { const end = Date.now() + 250; while (Date.now() < end) { /* spin */ } return ids.map((memberId) => ({ memberId, ok: true })); };
    const s = setup(undefined, { doctor: slow, recheckDeadlineMs: 100 });
    const r = await recheck(s.d, { runId: id, findings: "all" });
    expect(r.structuredContent.code).toBe("DEADLINE_EXCEEDED");
    expect(s.c.asks).toHaveLength(0);
    expect(runFiles().length).toBe(before);
  });

  it("RESULT_TOO_LARGE carries the child runId and saved, and names history only when saved", async () => {
    const id = await seed();
    fix();
    const huge = rr([{ id: 1, status: "resolved", line: 2, quote: "fixed", reason: "x".repeat(300_000) } as any]);
    let r = await recheck(setup(() => huge).d, { runId: id, findings: "all", noSave: true });
    expect(r.structuredContent).toMatchObject({ code: "RESULT_TOO_LARGE", runId: null, saved: false });
    expect(r.structuredContent.message).not.toContain("saved run");
    r = await recheck(setup(() => huge).d, { runId: id, findings: "all" });
    expect(r.structuredContent).toMatchObject({ code: "RESULT_TOO_LARGE", saved: true });
    expect(r.structuredContent.message).toContain("see the saved run");
    expect((await loadRun(r.structuredContent.runId))?.kind).toBe("recheck");
  });

  const OVERSIZED = () => "é😀".repeat(75_000) + "\n\n" + "```json\n" + JSON.stringify({ findings: Array.from({ length: 200 }, (_, i) => ({
    path: "u.ts", line: 2, side: "new", severity: "major", title: `Finding ${i + 1}`, evidence: "unstaged", impact: "é".repeat(2_000), fix: "😀".repeat(1_000),
  })) }) + "\n```";

  it("rechecks a returned id above 1 from a saved oversized review", async () => {
    const r = await call(setup(OVERSIZED).d, "review_diff", { members: ["claude"] });
    const sc = r.structuredContent;
    expect(sc.saveStatus).toBe("saved");
    expect(sc.truncation.findingsOmitted).toBeGreaterThan(0);
    const pick = sc.findings.find((f: any) => f.id > 1);
    const saved = (await loadRun(sc.runId))!.transcript.findings!.items[pick.id - 1];
    fix();
    const out = await recheck(setup(() => rr([{ id: pick.id, status: "resolved", line: 2, quote: "fixed" }])).d, { runId: sc.runId, findings: [pick.id] });
    expect(out.isError, JSON.stringify(out.structuredContent)).toBeFalsy();
    expect(out.structuredContent.rows).toHaveLength(1);
    expect(out.structuredContent.rows[0]).toMatchObject({ path: saved.path, title: saved.title });
    expect(saved.title).toBe(pick.title);
  });

  it("an unsaved oversized review is no recheck parent", async () => {
    const r = await call(setup(OVERSIZED).d, "review_diff", { members: ["claude"], noSave: true });
    expect(r.structuredContent.saveStatus).toBe("no_save");
    const { c, d } = setup();
    const out = await recheck(d, { runId: r.structuredContent.runId, findings: [2] });
    expect(out.structuredContent.code).toBe("PARENT_NOT_FOUND");
    none(c);
  });

  it("INVALID_INPUT costs no probes; ids are deduped", async () => {
    const id = await seed();
    const bad: Array<Record<string, unknown>> = [
      { runId: id, findings: [] }, { runId: id, findings: [0] }, { runId: id, findings: [1.5] },
      { runId: id, findings: Array.from({ length: 129 }, (_, i) => i + 1) }, { runId: "../x", findings: "all" },
      { runId: "a".repeat(129), findings: "all" }, { runId: id, findings: "all", extra: 1 }, { runId: id, findings: "all", member: "nobody" },
      { runId: id, findings: [5] },
    ];
    for (const a of bad) {
      const s = setup();
      const r = await recheck(s.d, a);
      expect([JSON.stringify(a).slice(0, 40), r.structuredContent?.code]).toEqual([JSON.stringify(a).slice(0, 40), "INVALID_INPUT"]);
      none(s.c);
    }
    fix();
    const r = await recheck(setup().d, { runId: id, findings: [1, 1], noSave: true });
    expect(r.structuredContent.rows).toHaveLength(1);
  });

  it("settles every row from capture with no call, and saves the child", async () => {
    const id = await seed();
    rmSync(join(wt, "u.ts"));
    const s = setup();
    const r = await recheck(s.d, { runId: id, findings: "all" });
    expect(r.structuredContent.rows[0]).toMatchObject({ status: "cant_tell", reason: "path removed or moved" });
    expect(r.structuredContent.saved).toBe(true);
    expect(r.structuredContent.diagnostics.settled[0]).toMatchObject({ id: 1, reasonCode: "removed" });
    expect(r.content[0].text).toContain("no model call; all findings settled as cant_tell");
    expect((await loadRun(r.structuredContent.runId))!.recheck).toMatchObject({ calls: 0, citationScope: "matched_region_v1", evidence: "" });
    none(s.c);
  });

  it("EVIDENCE_TOO_LARGE and CAPTURE_REFUSED spend nothing", async () => {
    const id = await seed();
    w("u.ts", `u0\n${"x".repeat(25000)}\nend\n`);
    let s = setup();
    expect((await recheck(s.d, { runId: id, findings: "all" })).structuredContent.code).toBe("EVIDENCE_TOO_LARGE");
    none(s.c);
    rewrite(id, (j) => { j.artifactSource.baseSha = "c".repeat(40); });
    s = setup();
    expect((await recheck(s.d, { runId: id, findings: "all" })).structuredContent.code).toBe("CAPTURE_REFUSED");
    none(s.c);
  });

  it("a not-ready member is FAILED before any ask, nothing written", async () => {
    const id = await seed();
    fix();
    const before = runFiles().length;
    const s = setup(undefined, { notReady: true });
    const r = await recheck(s.d, { runId: id, findings: "all", member: "local-qwen" });
    expect(r.structuredContent.code).toBe("FAILED");
    expect(r.structuredContent.message).toContain("local-qwen qwen:1 missing: not pulled");
    expect(s.c.asks).toHaveLength(0);
    expect(runFiles().length).toBe(before);
  });

  it("local-only policy routes through the loopback adapter; a hosted member is POLICY_REFUSED", async () => {
    const id = await seed();
    fix();
    await writePolicy(phome, wt, { localOnly: true, noSave: false });
    let s = setup();
    const r = await recheck(s.d, { runId: id, findings: "all" });
    expect(r.isError).toBeFalsy();
    expect([s.c.verify, s.c.lroster, s.c.doctor, s.c.asks.length]).toEqual([1, 1, 0, 1]);
    s = setup();
    expect((await recheck(s.d, { runId: id, findings: "all", member: "claude" })).structuredContent.code).toBe("POLICY_REFUSED");
    none(s.c);
  });

  it("a member error is FAILED without provider stderr, and no response carries the raw patch", async () => {
    const id = await seed();
    fix();
    const s = setup(undefined, { member: (mid) => ({ id: mid, name: mid, async *ask(): AsyncIterable<string> { throw new MemberError(mid, "exit", "SECRET-STDERR"); } }) });
    const r = await recheck(s.d, { runId: id, findings: "all" });
    expect(r.structuredContent.code).toBe("FAILED");
    expect(JSON.stringify(r)).not.toContain("SECRET-STDERR");
    const ok = await recheck(setup().d, { runId: id, findings: "all", noSave: true });
    expect(JSON.stringify(ok)).not.toContain("diff --git");
  });

  it("a blocked capture keeps the server responsive, cancels cleanly and recovers", async () => {
    const id = await seed();
    fix();
    rmSync(join(bin, "git"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" diff "*) exec /bin/sleep 20;; esac\nexec "${GIT}" "$@"\n`, { mode: 0o755 });
    const { client, close } = await connect(setup().d);
    const args = { runId: id, findings: "all" };
    const acs = Array.from({ length: 4 }, () => new AbortController());
    const blocked = acs.map((ac) => client.callTool({ name: "recheck_diff", arguments: args }, { signal: ac.signal }).catch(() => "aborted"));
    await sleep(500);
    const t0 = Date.now();
    const busy: any = await client.callTool({ name: "recheck_diff", arguments: args });
    expect(busy.structuredContent.code).toBe("BUSY");
    expect(Date.now() - t0).toBeLessThan(1000);
    const t1 = Date.now();
    acs.forEach((ac) => ac.abort());
    expect(await Promise.all(blocked)).toEqual(["aborted", "aborted", "aborted", "aborted"]);
    expect(Date.now() - t1).toBeLessThan(1000);
    await sleep(300);
    rmSync(join(bin, "git")); symlinkSync(GIT, join(bin, "git"));
    const before = runFiles().length;
    const ok: any = await client.callTool({ name: "recheck_diff", arguments: { ...args, noSave: true } });
    expect(ok.isError).toBeFalsy();
    expect(runFiles().length).toBe(before);
    await close();
  });

  const hang = (mid: string): CouncilMember => ({
    id: mid, name: mid,
    async *ask(_p, signal) { await new Promise<void>((_, rej) => signal.addEventListener("abort", () => rej(new MemberError(mid, "cancelled", "aborted")))); yield ""; },
  });

  it("a deadline before dispatch is DEADLINE_EXCEEDED, writes nothing and frees the slot", async () => {
    const id = await seed();
    fix();
    const before = runFiles().length;
    const { client, close } = await connect(setup(undefined, { member: hang, recheckDeadlineMs: 100 }).d);
    const r: any = await client.callTool({ name: "recheck_diff", arguments: { runId: id, findings: "all" } });
    expect(r.structuredContent.code).toBe("DEADLINE_EXCEEDED");
    expect(runFiles().length).toBe(before);
    for (let i = 0; i < 4; i++) expect(((await client.callTool({ name: "recheck_diff", arguments: { runId: id, findings: "all" } })) as any).structuredContent.code).toBe("DEADLINE_EXCEEDED");
    await close();
  });

  it("a deadline during the save does not discard finished rows", async () => {
    const id = await seed();
    fix();
    // The deadline must outlast capture + member under full-suite load, then expire during the save.
    const slowSave = async (rec: Parameters<typeof saveRun>[0]) => { await sleep(2000); return saveRun(rec); };
    const r = await recheck(setup(undefined, { recheckDeadlineMs: 1500, saveRun: slowSave }).d, { runId: id, findings: "all" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.saved).toBe(true);
    expect((await loadRun(r.structuredContent.runId))?.kind).toBe("recheck");
  });

  it("a client cancel after the deadline expired writes nothing and frees the slot", async () => {
    const id = await seed();
    fix();
    const before = runFiles().length;
    const { client, close } = await connect(setup(undefined, { member: hang, recheckDeadlineMs: 150 }).d);
    const ac = new AbortController();
    const p = client.callTool({ name: "recheck_diff", arguments: { runId: id, findings: "all" } }, { signal: ac.signal }).catch(() => "aborted");
    await sleep(300);
    ac.abort();
    await p;
    await sleep(200);
    expect(runFiles().length).toBe(before);
    const again: any = await client.callTool({ name: "recheck_diff", arguments: { runId: id, findings: "all", noSave: true } });
    expect(again.structuredContent.code).not.toBe("BUSY");
    await close();
  });

  it("a cancel during capture writes nothing and frees the slot", async () => {
    const id = await seed();
    fix();
    rmSync(join(bin, "git"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" diff "*) exec /bin/sleep 20;; esac\nexec "${GIT}" "$@"\n`, { mode: 0o755 });
    const before = runFiles().length;
    const { client, close } = await connect(setup().d);
    const ac = new AbortController();
    const p = client.callTool({ name: "recheck_diff", arguments: { runId: id, findings: "all" } }, { signal: ac.signal }).catch(() => "aborted");
    await sleep(400);
    ac.abort();
    expect(await p).toBe("aborted");
    await sleep(300);
    rmSync(join(bin, "git")); symlinkSync(GIT, join(bin, "git"));
    const ok: any = await client.callTool({ name: "recheck_diff", arguments: { runId: id, findings: "all", noSave: true } });
    expect(ok.isError).toBeFalsy();
    expect(runFiles().length).toBe(before);
    await close();
  });

  it("request noSave and policy noSave write no child; a failed save keeps the rows with a warning", async () => {
    const id = await seed();
    fix();
    const before = runFiles().length;
    let r = await recheck(setup().d, { runId: id, findings: "all", noSave: true });
    expect([r.structuredContent.saved, r.structuredContent.runId]).toEqual([false, null]);
    await writePolicy(phome, wt, { localOnly: false, noSave: true });
    r = await recheck(setup().d, { runId: id, findings: "all" });
    expect([r.structuredContent.saved, r.structuredContent.runId]).toEqual([false, null]);
    expect(runFiles().length).toBe(before);
    rmSync(join(phome), { recursive: true, force: true }); mkdirSync(phome);
    const boom = async () => { throw new Error("disk full"); };
    r = await recheck(setup(undefined, { saveRun: boom }).d, { runId: id, findings: "all" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.saved).toBe(false);
    expect(r.structuredContent.rows).toHaveLength(1);
    expect(r.structuredContent.warnings.join("\n")).toContain("could not save recheck");
  });

  it("never writes to stdout", async () => {
    const id = await seed();
    fix();
    const out = vi.spyOn(process.stdout, "write");
    const log = vi.spyOn(console, "log");
    const r = await recheck(setup().d, { runId: id, findings: "all" });
    expect(r.isError).toBeFalsy();
    expect(out).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

describe("recheck_diff citation scope", () => {
  const LONG = (edits: Record<number, string> = {}) => Array.from({ length: 16 }, (_, i) => edits[i + 1] ?? `L${i + 1}`).join("\n") + "\n";
  const TWO = "```json\n" + JSON.stringify({ findings: [3, 12].map((line, i) => ({ path: "u.ts", line, side: "new", severity: "major", title: `F${i + 1}`, evidence: line === 3 ? "X3" : "Y12", impact: "bad" })) }) + "\n```";

  it("see it run: recheck citations stay in the matched region", async () => {
    w("u.ts", LONG()); git(wt, "add", "u.ts"); git(wt, "commit", "-qm", "long");
    w("u.ts", LONG({ 3: "X3", 12: "Y12", 15: "Z15" }));
    const id = await seed({}, `Prose.\n\n${TWO}`);
    const cli = async (reply: string, save: boolean) => {
      const c = { doctor: 0, roster: 0, asks: 0 };
      let o = "";
      const deps: RunDeps = {
        roster: (ids) => { c.roster++; return ids.map((mid) => mockMember({ id: mid, respond: () => { c.asks++; return reply; } })); },
        doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
        cwd: wt, policyHome: phome, out: (x) => { o += x + "\n"; }, err: () => {},
      };
      await main(["review", "--recheck", id, "--finding", "all", "--json", ...(save ? [] : ["--no-save"])], deps, false);
      return { doc: JSON.parse(o), c };
    };

    // Both reported edits gone with a neighbour changed, a third kept: no model call anywhere.
    w("u.ts", LONG({ 2: "N2", 11: "N11", 15: "Z15" }));
    const a = await cli("{}", false);
    const s1 = setup();
    const m1 = (await recheck(s1.d, { runId: id, findings: "all", noSave: true })).structuredContent;
    expect(a.doc.rows.map((r: any) => [r.status, r.reasonCode])).toEqual([["cant_tell", "current_region_unmatched"], ["cant_tell", "current_region_unmatched"]]);
    expect(m1.rows).toEqual(a.doc.rows);
    expect(a.c).toEqual({ doctor: 0, roster: 0, asks: 0 });
    none(s1.c);

    // Both fixed, lines inserted above; one reply cites finding 1's shifted line for both findings.
    w("u.ts", "n1\nn2\nn3\n" + LONG({ 3: "X3fix", 12: "Y12fix", 15: "Z15" }));
    const reply = rr([{ id: 1, status: "resolved", line: 6, quote: "X3fix" }, { id: 2, status: "resolved", line: 6, quote: "X3fix" }]);
    const b = await cli(reply, false);
    const s2 = setup(() => reply);
    const m2 = (await recheck(s2.d, { runId: id, findings: "all" })).structuredContent;
    expect(b.c.asks).toBe(1);
    expect(s2.c.asks).toHaveLength(1);
    expect(b.doc.rows.map((r: any) => [r.status, r.reasonCode])).toEqual([["resolved", undefined], ["cant_tell", "reply_citation_outside_region"]]);
    expect(m2.rows).toEqual(b.doc.rows);
    const child = (await loadRun(m2.runId))!.recheck!;
    expect(child).toMatchObject({ calls: 1, citationScope: "matched_region_v1" });
    expect(child.evidence.length).toBeGreaterThan(0);
    expect(child.evidence.length).toBeLessThan(24000);
    expect(child.rows).toEqual(m2.rows);
  });
});
