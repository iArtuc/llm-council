import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import { CouncilMember, DEFAULTS, loadRun, MemberError, mockMember, writePolicy } from "@council/engine";
import { buildMcpServer, McpDeps } from "../src/mcp.js";
import { CONTEXT_HEADING } from "../src/file-capture.js";
import { DIAG_MAX, prepareReviewPlan } from "../src/review-plan.js";

// In-memory MCP client against review_diff with counting mock members: a refused call is provably silent.
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const MARK_PATCH = "PATCH-MARKER-xyz";
const MARK_FILE = "CONTRACT-MARKER-xyz";

let wt: string, bin: string, home: string, phome: string;
let savedPath: string | undefined, savedHome: string | undefined;
let asks: string[];
const git = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: wt, encoding: "utf8" });
const w = (f: string, c: string) => writeFileSync(join(wt, f), c);
const runFiles = () => { try { return readdirSync(join(home, "runs")).filter((f) => f.endsWith(".json")); } catch { return []; } };

beforeEach(() => {
  wt = mk("council-rf-wt-"); bin = mk("council-rf-bin-"); home = mk("council-rf-home-"); phome = mk("council-rf-ph-");
  symlinkSync(GIT, join(bin, "git"));
  git("init", "-q", "-b", "main");
  w("a.ts", "const x = 1;\n"); git("add", "."); git("commit", "-qm", "base");
  w("a.ts", `const x = 2; // ${MARK_PATCH}\n`);
  w("contract.md", `contract ${MARK_FILE} one\n`);
  w("other.md", "other doc\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
  vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434");
  asks = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  for (const d of [wt, bin, home, phome]) rmSync(d, { recursive: true, force: true });
});

const make = (id: string): CouncilMember => mockMember({ id, respond: (p) => { asks.push(p); return `Prose review.\n\n\`\`\`json\n{"findings": []}\n\`\`\``; } });
const deps = (): McpDeps => ({
  roster: (ids) => ids.map(make),
  doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
  save: async () => {},
  policyHome: phome,
  worktree: { launchPath: wt, root: wt },
});
async function call(args: Record<string, unknown>, signal?: AbortSignal, over: Partial<McpDeps> = {}, tool = "review_diff"): Promise<any> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer({ ...deps(), ...over });
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  try { return await client.callTool({ name: tool, arguments: { members: ["claude"], ...args } }, signal ? { signal } : undefined); }
  finally { await client.close(); await server.close(); }
}
const prev = async (args: Record<string, unknown> = {}) => (await call({ preview: true, contextFiles: ["contract.md"], ...args }));

describe("review_diff fingerprint", () => {
  it("previews with an attachment, calling no model and saving nothing", async () => {
    const r = await prev();
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "ready", schemaVersion: 1, shape: "solo" });
    expect(r.structuredContent.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(r.structuredContent.attachments[0].path).toBe("contract.md");
    expect(asks).toEqual([]);
    expect(runFiles()).toEqual([]);
  });

  it("runs the previewed plan: same opening bytes, same saved snapshot and patch range", async () => {
    const p = (await prev({ includePreviewText: true })).structuredContent;
    const r = await call({ requireFingerprint: p.fingerprint, contextFiles: ["contract.md"] });
    expect(r.isError).toBeFalsy();
    expect(asks[0]).toBe(p.prompts.opening.text);
    expect(runFiles()).toHaveLength(1);
    const rec = (await loadRun(runFiles()[0].slice(0, -5)))!;
    expect(rec.artifact!.length).toBe(p.artifact.units);
    expect(rec.artifactSource).toMatchObject({ patchRange: p.source.patchRange, contextFiles: [{ path: "contract.md" }] });
  });

  it("refuses with FINGERPRINT_MISMATCH, silent and unsaved, for every changed input", async () => {
    const two = { contextFiles: ["contract.md", "other.md"] };
    const base = (await prev(two)).structuredContent.fingerprint as string;
    const local = (await call({ preview: true, members: ["local-qwen"], ...two })).structuredContent.fingerprint as string;
    const cases: Array<[string, Record<string, unknown>, () => void, string?]> = [
      ["attachment", two, () => w("contract.md", `contract ${MARK_FILE} two\n`)],
      ["order", { contextFiles: ["other.md", "contract.md"] }, () => {}],
      ["noSave", { ...two, noSave: true }, () => {}],
      ["question", { ...two, question: "steer" }, () => {}],
      ["members", { ...two, members: ["claude", "codex"] }, () => {}],
      ["model", { ...two, members: ["local-qwen"] }, () => vi.stubEnv("COUNCIL_LOCAL_MODEL", "qwen3:other"), local],
    ];
    for (const [label, args, mutate, hash] of cases) {
      mutate();
      const r = await call({ requireFingerprint: hash ?? base, ...args });
      expect(r.isError, label).toBe(true);
      expect(r.structuredContent.code, label).toBe("FINGERPRINT_MISMATCH");
      expect(r.structuredContent.expected, label).toBe(hash ?? base);
      expect(r.structuredContent.actual, label).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(asks, label).toEqual([]);
      expect(runFiles(), label).toEqual([]);
    }
  });

  it("a one-byte attachment growth after a preview is a FINGERPRINT_MISMATCH with no ask and no save", async () => {
    const args = { contextFiles: ["contract.md"] };
    const hash = (await prev(args)).structuredContent.fingerprint as string;
    w("contract.md", `contract ${MARK_FILE} one!\n`);
    const r = await call({ requireFingerprint: hash, ...args });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe("FINGERPRINT_MISMATCH");
    expect(asks).toEqual([]);
    expect(runFiles()).toEqual([]);
  });

  it("reports an oversize attachment as a blocked preview, not an error", async () => {
    w("big.md", "x");
    const end = (await prev({ contextFiles: ["big.md"] })).structuredContent.source.patchRange.end as number;
    for (let n = 0; n < 24000; n++) {
      const header = `=== FILE "big.md" (${n} bytes, ${n} chars) ===\n`;
      if (end + 1 + CONTEXT_HEADING.length + 1 + header.length + n + 1 === 24001) { w("big.md", "a".repeat(n)); break; }
    }
    const r = await prev({ contextFiles: ["big.md"] });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "blocked", fingerprint: null });
    expect(r.structuredContent.blockers[0].code).toBe("DIFF_TOO_LARGE");
  });

  it("rejects bad new inputs with INVALID_INPUT", async () => {
    const h = "sha256:" + "a".repeat(64);
    for (const args of [{ contextFiles: ["../x"] }, { contextFiles: Array(33).fill("a.md") }, { preview: true, requireFingerprint: h }, { includePreviewText: true }, { requireFingerprint: "nope" }]) {
      const r = await call(args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.structuredContent.code, JSON.stringify(args)).toBe("INVALID_INPUT");
    }
    expect(asks).toEqual([]);
  });

  it("refuses a symlinked attachment on a run with CAPTURE_REFUSED", async () => {
    symlinkSync(join(wt, "contract.md"), join(wt, "link.md"));
    const r = await call({ contextFiles: ["link.md"] });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe("CAPTURE_REFUSED");
    expect(asks).toEqual([]);
  });

  it("a cancelled request calls no model and saves nothing", async () => {
    const ac = new AbortController();
    const pending = call({ contextFiles: ["contract.md", "other.md"] }, ac.signal).catch((e) => e);
    ac.abort();
    expect(await pending).toBeInstanceOf(Error);
    await new Promise((r) => setTimeout(r, 100));
    expect(asks).toEqual([]);
    expect(runFiles()).toEqual([]);
  });

  it("keeps artifact text out of the preview unless includePreviewText, and then only in the opening text", async () => {
    const plain = (await prev()).structuredContent;
    expect(JSON.stringify(plain)).not.toContain(MARK_PATCH);
    expect(JSON.stringify(plain)).not.toContain(MARK_FILE);
    const r = await prev({ includePreviewText: true });
    const { text, ...opening } = r.structuredContent.prompts.opening;
    expect(text).toContain(MARK_PATCH);
    expect(text).toContain(MARK_FILE);
    expect(JSON.stringify({ ...r.structuredContent, prompts: { ...r.structuredContent.prompts, opening } })).not.toContain(MARK_FILE);
    expect(r.content[0].text).not.toContain(MARK_FILE);
  });

  it("never echoes OLLAMA_HOST's value in review_diff or preview_council", async () => {
    const SECRET = "S3cretPW-xyz";
    vi.stubEnv("OLLAMA_HOST", `http://user:${SECRET}@127.0.0.1:11434`);
    const over: Partial<McpDeps> = { readiness: async () => { throw new Error("readiness must not run"); } };
    const local = { members: ["local-qwen", "claude"] };
    const results = [
      await call({ ...local, preview: true }, undefined, over),
      await call(local, undefined, over),
      await call(local, undefined, over, "preview_council"),
    ];
    expect(results[0].structuredContent.blockers[0].code).toBe("CONFIG_INVALID");
    expect(results[1].structuredContent.code).toBe("CONFIG_INVALID");
    expect(results[2].structuredContent.code).toBe("CONFIG_INVALID");
    await writePolicy(phome, wt, { localOnly: true, noSave: false });
    results.push(await call({ ...local, preview: true }, undefined, over), await call(local, undefined, over));
    expect(results[3].structuredContent.blockers[0].code).toBe("POLICY_REFUSED");
    expect(results[4].structuredContent.code).toBe("POLICY_REFUSED");
    for (const r of results) {
      expect(JSON.stringify(r)).not.toContain(SECRET);
      expect(JSON.stringify(r)).toContain("OLLAMA_HOST");
    }
    expect(asks).toEqual([]);
  });

  it("a failed private pin is no usable roster: a blocked preview and a FAILED run that keeps the reason", async () => {
    await writePolicy(phome, wt, { localOnly: true, noSave: false });
    const over: Partial<McpDeps> = { localOllama: { verify: async () => { throw new Error("model qwen3.5:27b is not installed"); }, roster: () => [] } };
    const pv = await call({ members: ["local-qwen"], preview: true }, undefined, over);
    expect(pv.isError).toBeFalsy();
    expect(pv.structuredContent.blockers[0].code).toBe("NO_USABLE_MEMBERS");
    const run = await call({ members: ["local-qwen"] }, undefined, over);
    expect(run.isError).toBe(true);
    expect(run.structuredContent.code).toBe("FAILED");
    expect(run.content[0].text).toContain("qwen3.5:27b is not installed");
    expect(asks).toEqual([]);
    expect(runFiles()).toEqual([]);
  });

  it("bounds probe output in a preview to short single-line rows", async () => {
    const huge = "probe failed\n" + "z".repeat(150_000);
    const r = await call({ members: ["claude", "codex"], preview: true }, undefined, {
      doctor: async (ids) => ids.map((memberId) => (memberId === "claude" ? { memberId, ok: true } : { memberId, ok: false, error: huge })),
    });
    expect(r.isError).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(10_000);
    const [row] = r.structuredContent.members.skipped;
    expect(row.reason.length).toBeLessThanOrEqual(DIAG_MAX);
    expect(row.reason).not.toMatch(/[\r\n]/);
  });

  it("caps a preview result at the run result size, as RESULT_TOO_LARGE", async () => {
    const endpoint = `http://127.0.0.1:11434/${"p".repeat(300_000)}`;
    const r = await call({ members: ["local-qwen"], preview: true }, undefined, {
      readiness: async (ids) => ids.map((memberId) => ({ memberId, tag: "qwen3.5:27b", private: false, endpoint, cli: "ok" as const, daemon: "reachable" as const, install: "installed" as const, ready: true })),
    });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe("RESULT_TOO_LARGE");
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(262_144);
    expect(asks).toEqual([]);
    expect(runFiles()).toEqual([]);
  });
});

describe("untracked preview fingerprint", () => {
  beforeEach(() => { mkdirSync(join(wt, "src")); w("src/new.ts", "const n = 1;\nconst m = 2;\n"); });
  const INC = { includeUntracked: true, paths: ["src/new.ts"] };

  it("previews the manifest; a same-size edit or staging refuses a guarded run silently", async () => {
    const p = (await call({ preview: true, ...INC })).structuredContent;
    expect(p.status).toBe("ready");
    expect(p.source.untrackedAdded).toEqual([{ path: "src/new.ts", bytes: 26 }]);
    const ok = await call({ requireFingerprint: p.fingerprint, ...INC });
    expect(ok.isError).toBeFalsy();
    expect(runFiles()).toHaveLength(1);

    asks.length = 0;
    w("src/new.ts", "const n = 1;\nconst m = 3;\n");
    const edited = await call({ requireFingerprint: p.fingerprint, ...INC });
    expect(edited.structuredContent.code).toBe("FINGERPRINT_MISMATCH");
    w("src/new.ts", "const n = 1;\nconst m = 2;\n");
    git("add", "src/new.ts");
    const staged = await call({ requireFingerprint: p.fingerprint, ...INC });
    expect(staged.structuredContent.code).toBe("FINGERPRINT_MISMATCH");
    expect(asks).toEqual([]);
    expect(runFiles()).toHaveLength(1);
  });
});

describe("review_diff call budget", () => {
  const THREE = ["claude", "codex", "gemini"];
  const BUDGET = { maxCalls: 24, maxDebateRounds: 2, byStage: { answer: 3, initialRank: 6, debate: 6, rerank: 6, chairman: 3 } };
  const ARGS = { members: THREE, rounds: 2, deadline: 30 };
  const planInput = () => ({
    mode: "review" as const, selector: "worktree" as const, paths: [], contextFiles: [], contextCwd: wt, contextFlag: "contextFiles", question: "",
    requestedMembers: THREE, members: THREE, policyDropped: [], policy: null, chairman: DEFAULTS.chairman, quick: false, rounds: 2 as const,
    deadlineSec: 30, noSave: false, workspace: wt, signal: new AbortController().signal,
  });
  // Worst case: every reviewer's first ballot of each rank pass fails once, every chair attempt fails.
  const forced = (): Partial<McpDeps> => {
    const firsts = new Set<string>();
    let debated = 0;
    return {
      roster: (ids) => ids.map((id) => mockMember({
        id,
        respond: (p) => {
          asks.push(p);
          if (p.includes("You are the chairman")) throw new MemberError(id, "exit", "chair boom");
          if (p.includes('"rebuttal"')) { debated++; return JSON.stringify({ rebuttal: "r", revised: "rev" }); }
          if (p.includes('"ranking"')) {
            const pass = `${id}:${debated > 0}`;
            if (!firsts.has(pass)) { firsts.add(pass); throw new MemberError(id, "exit", "ballot boom"); }
            const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
            return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
          }
          return "opening";
        },
      })),
    };
  };

  it("previews the same budget and fingerprint as the shared plan (the CLI's), with no call and no save", async () => {
    const r = await call({ preview: true, ...ARGS });
    expect(r.structuredContent.callBudget).toEqual(BUDGET);
    expect(asks).toEqual([]);
    expect(runFiles()).toEqual([]);
    const cli = await prepareReviewPlan(planInput(), deps() as never);
    if (cli.status !== "ready") throw new Error("blocked");
    expect(cli.preview.callBudget).toEqual(r.structuredContent.callBudget);
    expect(cli.fingerprint).toBe(r.structuredContent.fingerprint);
  });

  it("a guarded run under worst-case forcing reaches the budget and never passes it", async () => {
    const hash = (await call({ preview: true, ...ARGS })).structuredContent.fingerprint;
    const r = await call({ requireFingerprint: hash, ...ARGS }, undefined, forced());
    expect(r.structuredContent.code).toBe("NO_VERDICT");
    expect(asks).toHaveLength(24);
  });

  it("a changed deadline or rounds is FINGERPRINT_MISMATCH with no new call and no save; a v1 hash too", async () => {
    const hash = (await call({ preview: true, ...ARGS })).structuredContent.fingerprint;
    for (const change of [{ deadline: 31 }, { rounds: 1 }]) {
      const r = await call({ requireFingerprint: hash, ...ARGS, ...change });
      expect(r.structuredContent.code, JSON.stringify(change)).toBe("FINGERPRINT_MISMATCH");
    }
    const plan = await prepareReviewPlan(planInput(), deps() as never);
    if (plan.status !== "ready") throw new Error("blocked");
    const { callBudget: _drop, ...rest } = plan.fingerprintInput as Record<string, unknown>;
    const v1 = "sha256:" + createHash("sha256").update(JSON.stringify({ ...rest, v: 1, rounds: 2 })).digest("hex");
    const r = await call({ requireFingerprint: v1, ...ARGS });
    expect(r.structuredContent.code).toBe("FINGERPRINT_MISMATCH");
    expect(asks).toEqual([]);
    expect(runFiles()).toEqual([]);
  });

  it("quick previews ignore the default deadline", async () => {
    const q = (await call({ preview: true, members: THREE, quick: true })).structuredContent.fingerprint;
    expect((await call({ preview: true, members: THREE, quick: true, deadline: 120 })).structuredContent.fingerprint).toBe(q);
  });
});
