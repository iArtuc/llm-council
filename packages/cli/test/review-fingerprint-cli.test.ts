import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { CouncilMember, loadRun, MemberError, mockMember, RunRecord, writePolicy } from "@council/engine";
import { prepareReviewPlan, ReviewPlanInput } from "../src/review-plan.js";
import { CONTEXT_HEADING } from "../src/file-capture.js";
import type { RunDeps } from "../src/run.js";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

// In-process main(); PATH holds only a `git` symlink. Members are counting mocks, so a refused run is provably silent.
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const MARK_PATCH = "PATCH-MARKER-xyz";
const MARK_FILE = "CONTRACT-MARKER-xyz";

let repo: string, bin: string, h: MainHarness;
let asks: string[], rosterCwds: Array<string | undefined>, doctorOk: boolean;
/** Worst-case forcing: every reviewer's first ballot of each rank pass fails once, every chair attempt fails. */
let force = false;
const firstBallots = new Set<string>();
let debated = 0;
const git = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
const w = (p: string, c: string) => writeFileSync(join(repo, p), c);
const load = async (file: string): Promise<RunRecord> => {
  const before = process.env.COUNCIL_HOME; // the harness restores the env after each run
  process.env.COUNCIL_HOME = h.home;
  try { return (await loadRun(file.slice(0, -5)))!; } finally { if (before === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = before; }
};
const savedRuns = (): string[] => { try { return readdirSync(join(h.home, "runs")).filter((f) => f.endsWith(".json")).sort(); } catch { return []; } };

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "rfp-repo-")));
  bin = mkdtempSync(join(tmpdir(), "rfp-bin-"));
  h = createHarness();
  symlinkSync(GIT, join(bin, "git"));
  git("init", "-q", "-b", "main");
  w("a.ts", "const x = 1;\n");
  git("add", "."); git("commit", "-qm", "base");
  w("a.ts", `const x = 2; // ${MARK_PATCH}\n`);
  w("contract.md", `contract ${MARK_FILE} one\n`);
  w("other.md", "other doc\n");
  mkdirSync(join(repo, "sub"));
  asks = []; rosterCwds = []; doctorOk = true; force = false; firstBallots.clear(); debated = 0;
});
afterEach(() => { for (const d of [repo, bin]) rmSync(d, { recursive: true, force: true }); h.cleanup(); });

const make = (id: string): CouncilMember => mockMember({
  id,
  respond: (p) => {
    asks.push(p);
    if (force) {
      if (p.includes("You are the chairman")) throw new MemberError(id, "exit", "chair boom");
      if (p.includes('"rebuttal"')) { debated++; return JSON.stringify({ rebuttal: "r", revised: "rev" }); }
      if (p.includes('"ranking"')) {
        const pass = `${id}:${debated > 0}`;
        if (!firstBallots.has(pass)) { firstBallots.add(pass); throw new MemberError(id, "exit", "ballot boom"); }
      }
    }
    if (p.includes("You are the chairman")) return "## Verdict\nfine\n\n## Points of contention\nnone\n\n## Dissent\nNone.";
    if (p.includes('"ranking"')) {
      const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
      return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
    }
    return `opening by ${id}`;
  },
});
const deps = (): Partial<RunDeps> => ({
  doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: doctorOk, ...(doctorOk ? {} : { error: "down" }) })),
  roster: (ids, _effort, cwd) => { rosterCwds.push(cwd); return ids.map(make); },
});
const cli = (args: string[], o: { cwd?: string; env?: Record<string, string | undefined> } = {}) =>
  h.run(args, { cwd: o.cwd ?? repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434", ...o.env }, deps: deps() });

const M3 = ["--members", "claude,codex,gemini", "--rounds", "0"];
const REVIEW = ["review", "--diff", "--context-file", "contract.md", "--context-file", "other.md", ...M3];
const preview = async (extra: string[] = [], o: Parameters<typeof cli>[1] = {}, base = REVIEW) => {
  const r = await cli([...base, "--preview", "--json", ...extra], o);
  return { r, p: JSON.parse(r.stdout) };
};
const guarded = (hash: string, extra: string[] = [], o: Parameters<typeof cli>[1] = {}, base = REVIEW) => cli([...base, "--require-fingerprint", hash, ...extra], o);

/** Body length that makes the framed single attachment put its `at`-th artifact unit at the emoji's high surrogate. */
async function emojiBody(at: number): Promise<string> {
  w("big.md", "x");
  const { p } = await preview([], {}, ["review", "--diff", "--context-file", "big.md", ...M3]);
  const end = p.source.patchRange.end as number;
  for (let k = 0; k < 8000; k++) {
    const body = "a".repeat(k) + "😀" + "b".repeat(50);
    const header = `=== FILE "big.md" (${Buffer.byteLength(body)} bytes, ${body.length} chars) ===\n`;
    if (end + 1 + CONTEXT_HEADING.length + 1 + header.length + k === at) return body;
  }
  throw new Error("no offset");
}

describe("review fingerprint CLI", () => {
  it("previews, then runs exactly that plan; a same-size edit to the attachment refuses with exit 4", async () => {
    const { r, p } = await preview();
    expect(r.code).toBe(0);
    expect(p.status).toBe("ready");
    expect(p.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual([]);

    const text = (await preview(["--include-preview-text"])).p.prompts.opening.text as string;
    const run = await guarded(p.fingerprint);
    expect(run.code).toBe(0);
    expect(asks.slice(0, 3)).toEqual([text, text, text]);
    expect(rosterCwds.every((c) => c === repo)).toBe(true);
    const saved = savedRuns();
    expect(saved).toHaveLength(1);
    const rec = await load(saved[0]);
    expect(rec.artifact!.length).toBe(p.artifact.units);
    expect(rec.artifactSource).toMatchObject({ kind: "git-diff", patchRange: p.source.patchRange });
    expect((rec.artifactSource as { contextFiles: Array<{ path: string }> }).contextFiles.map((f) => f.path)).toEqual(["contract.md", "other.md"]);

    asks.length = 0;
    w("contract.md", `contract ${MARK_FILE} two\n`);
    const bad = await guarded(p.fingerprint);
    expect(bad.code).toBe(4);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toMatch(/fingerprint mismatch: expected sha256:[0-9a-f]{64}, prepared sha256:[0-9a-f]{64}/);
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual(saved);
  });

  it("refuses each changed input with exit 4, no ask() and no saved run", async () => {
    const { p } = await preview();
    const cases: Array<[string, string[], () => void, string[]?]> = [
      ["patch", [], () => w("a.ts", `const x = 3; // ${MARK_PATCH}\n`)],
      ["steering", ["steer me"], () => {}],
      ["order", [], () => {}, ["review", "--diff", "--context-file", "other.md", "--context-file", "contract.md", ...M3]],
      ["members", [], () => {}, ["review", "--diff", "--context-file", "contract.md", "--context-file", "other.md", "--members", "claude,codex", "--rounds", "0"]],
      ["no-save", ["--no-save"], () => {}],
    ];
    for (const [label, extra, mutate, base] of cases) {
      mutate();
      const r = await guarded(p.fingerprint, extra, {}, base);
      expect(r.code, label).toBe(4);
      expect(asks, label).toEqual([]);
      expect(savedRuns(), label).toEqual([]);
    }
  });

  it("accepts --json and --format pr on a guarded run", async () => {
    const { p } = await preview();
    const j = await guarded(p.fingerprint, ["--json"]);
    expect(j.code).toBe(0);
    expect(JSON.parse(j.stdout).outcome).toBe("council_verdict");
    const pr = await guarded(p.fingerprint, ["--format", "pr"]);
    expect(pr.code).toBe(0);
    expect(pr.stdout.length).toBeGreaterThan(0);
  });

  it("a preview from a subdirectory matches a guarded run from the root", async () => {
    const sub = ["review", "--diff", "--context-file", "../contract.md", "--context-file", "../other.md", ...M3];
    const { p } = await preview([], { cwd: join(repo, "sub") }, sub);
    expect(p.workspace).toBe(repo);
    const r = await guarded(p.fingerprint);
    expect(r.code).not.toBe(4);
    expect(r.code).toBe(0);
    expect(rosterCwds.length).toBeGreaterThan(0);
    expect(rosterCwds.every((c) => c === repo)).toBe(true);
  });

  it("reports blocked previews as JSON with the exit code of the cause", async () => {
    let body = "";
    w("big.md", "x");
    const end = (await preview([], {}, ["review", "--diff", "--context-file", "big.md", ...M3])).p.source.patchRange.end as number;
    for (let n = 0; n < 24000; n++) {
      const header = `=== FILE "big.md" (${n} bytes, ${n} chars) ===\n`;
      if (end + 1 + CONTEXT_HEADING.length + 1 + header.length + n + 1 === 24001) { body = "a".repeat(n); break; }
    }
    w("big.md", body);
    const big = await preview([], {}, ["review", "--diff", "--context-file", "big.md", ...M3]);
    expect(big.r.code).toBe(2);
    expect(big.p).toMatchObject({ status: "blocked", fingerprint: null });
    expect(big.p.blockers[0].code).toBe("DIFF_TOO_LARGE");

    doctorOk = false;
    const none = await preview();
    expect(none.r.code).toBe(1);
    expect(none.p.blockers.map((b: { code: string }) => b.code)).toEqual(["NO_USABLE_MEMBERS"]);
    expect(asks).toEqual([]);
  });

  it("keeps artifact text out of previews and errors unless asked, and then only in the opening text", async () => {
    const plain = await preview();
    for (const s of [plain.r.stdout, plain.r.stderr]) { expect(s).not.toContain(MARK_PATCH); expect(s).not.toContain(MARK_FILE); }
    const withText = await preview(["--include-preview-text"]);
    expect(withText.r.stderr).not.toContain(MARK_PATCH);
    const { text, ...opening } = withText.p.prompts.opening;
    expect(text).toContain(MARK_PATCH);
    expect(text).toContain(MARK_FILE);
    expect(JSON.stringify({ ...withText.p, prompts: { ...withText.p.prompts, opening } })).not.toContain(MARK_FILE);
    w("contract.md", `contract ${MARK_FILE} two\n`);
    const bad = await guarded(plain.p.fingerprint);
    expect(bad.code).toBe(4);
    expect(bad.stderr).not.toContain(MARK_FILE);
    expect(bad.stderr).not.toContain(MARK_PATCH);
  });

  it("plain --preview still prints the text report", async () => {
    let doctorCalls = 0, rosterCalls = 0;
    const d = deps();
    const r = await h.run(["review", "--diff", "--preview"], {
      cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" },
      deps: { doctor: async (ids, ...a) => { doctorCalls++; return d.doctor!(ids, ...a); }, roster: (...a) => { rosterCalls++; return d.roster!(...a); } },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Git diff (worktree, ");
    expect(r.stdout).toMatch(/size: \d+ \/ 24000/);
    expect([doctorCalls, rosterCalls]).toEqual([0, 0]);
    expect(asks).toEqual([]);
  });

  it("a changed local model tag refuses a guarded run", async () => {
    const base = ["review", "--diff", "--context-file", "contract.md", "--members", "local-qwen,claude,codex", "--rounds", "0"];
    const { p } = await preview([], {}, base);
    expect(p.members.effective.find((m: { id: string }) => m.id === "local-qwen").model).toBe("qwen3.5:27b");
    const r = await guarded(p.fingerprint, [], { env: { COUNCIL_LOCAL_MODEL: "qwen3:other" } }, base);
    expect(r.code).toBe(4);
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual([]);
  });

  it("a workspace policy that turns saving off refuses a guarded run", async () => {
    const { p } = await preview();
    expect(p.save).toBe(true);
    await writePolicy(h.policyHome, repo, { localOnly: false, noSave: true });
    const r = await guarded(p.fingerprint);
    expect(r.code).toBe(4);
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual([]);
  });

  it("a policy refusal in a structured preview is a blocked preview with exit 2", async () => {
    await writePolicy(h.policyHome, repo, { localOnly: true, noSave: false });
    const { r, p } = await preview();
    expect(r.code).toBe(2);
    expect(p.status).toBe("blocked");
    expect(p.blockers[0].code).toBe("POLICY_REFUSED");
    expect(asks).toEqual([]);
  });

  it("previews and sends the same 8,000-unit rank clip, surrogate split included", async () => {
    w("big.md", await emojiBody(7999));
    const base = ["review", "--diff", "--context-file", "big.md", ...M3];
    const { p } = await preview([], {}, base);
    const row = p.prompts.stages.find((s: { stage: string }) => s.stage === "rank").artifact;
    expect(row).toMatchObject({ clipped: true });
    const r = await guarded(p.fingerprint, [], {}, base);
    expect(r.code).toBe(0);
    const rec = await load(savedRuns()[0]);
    const clipped = rec.artifact!.slice(0, 8000) + "\n…[truncated]";
    expect(row.units).toBe(clipped.length);
    const rank = asks.filter((a) => a.includes('"ranking"'));
    expect(rank.length).toBeGreaterThan(0);
    for (const a of rank) expect(a).toContain(clipped);
  });

  it("never echoes OLLAMA_HOST's value in a preview, blocker or doctor line", async () => {
    const SECRET = "S3cretPW-xyz";
    const run = (args: string[]) => h.run(args, {
      cwd: repo, path: bin, env: { OLLAMA_HOST: `http://user:${SECRET}@127.0.0.1:11434` },
      deps: { ...deps(), readiness: async () => { throw new Error("readiness must not run"); } },
    });
    const base = ["review", "--diff", "--members", "local-qwen,claude", "--rounds", "0", "--preview", "--json"];
    const plain = await run(base);
    expect(plain.code).toBe(2);
    expect(JSON.parse(plain.stdout).blockers[0].code).toBe("CONFIG_INVALID");
    const doc = await run(["doctor", "--members", "local-qwen"]);
    await writePolicy(h.policyHome, repo, { localOnly: true, noSave: false });
    const priv = await run(base);
    expect(priv.code).toBe(2);
    expect(JSON.parse(priv.stdout).blockers[0].code).toBe("POLICY_REFUSED");
    const privDoc = await run(["doctor", "--members", "local-qwen"]);
    for (const r of [plain, doc, priv, privDoc]) {
      expect(r.stdout + r.stderr).not.toContain(SECRET);
      expect(r.stderr).toContain("OLLAMA_HOST");
    }
    expect(asks).toEqual([]);
  });

  it("a failed private pin is a blocked preview with exit 1; a policy refusal stays exit 2", async () => {
    await writePolicy(h.policyHome, repo, { localOnly: true, noSave: false });
    const r = await h.run(["review", "--diff", "--members", "local-qwen", "--rounds", "0", "--preview", "--json"], {
      cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" },
      deps: { ...deps(), localOllama: { verify: async () => { throw new Error("model qwen3.5:27b is not installed"); }, roster: () => [] } },
    });
    expect(r.code).toBe(1);
    const p = JSON.parse(r.stdout);
    expect(p.status).toBe("blocked");
    expect(p.blockers[0].code).toBe("NO_USABLE_MEMBERS");
    expect(p.blockers[0].message).toContain("qwen3.5:27b is not installed");
    expect(asks).toEqual([]);
  });

  it("applies the review-only scope check after `profile load` too", async () => {
    let doctorCalls = 0;
    const run = (args: string[]) => h.run(args, {
      cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" },
      deps: { ...deps(), doctor: async (ids) => { doctorCalls++; return ids.map((memberId) => ({ memberId, ok: true })); } },
    });
    expect((await run(["profile", "save", "ak", "--members", "claude"])).code).toBe(0);
    for (const extra of [["--preview", "--json"], ["--require-fingerprint", `sha256:${"a".repeat(64)}`]]) {
      const r = await run(["profile", "load", "ak", "--diff", ...extra, ...M3]);
      expect(r.code, extra[0]).toBe(2);
      expect(r.stderr).toContain(`${extra[0] === "--preview" ? "--preview --json" : "--require-fingerprint"} only applies to Git-diff review or critique`);
      expect(r.stdout).toBe("");
    }
    expect(doctorCalls).toBe(0);
    expect((await run(["profile", "save", "rv", "--mode", "review"])).code).toBe(0);
    const ok = await run(["profile", "load", "rv", "--diff", "--preview", "--json", ...M3]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout).mode).toBe("review");
    expect(asks).toEqual([]);
  });

  it("rejects the preview outside review/critique, and takes the mode from a saved profile", async () => {
    const ask = await cli(["ask", "--diff", "--preview", "--json", ...M3]);
    expect(ask.code).toBe(2);
    expect(ask.stderr).toContain("--preview --json only applies to Git-diff review or critique");
    expect((await cli(["profile", "save", "rv", "--mode", "review"])).code).toBe(0);
    const r = await cli(["--profile", "rv", "--diff", "--preview", "--json", ...M3]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).mode).toBe("review");
  });
});

describe("guarded untracked review", () => {
  const INC = ["review", "--diff", "--include-untracked", "--path", "src/new.ts", ...M3];
  beforeEach(() => { mkdirSync(join(repo, "src")); w("src/new.ts", "const n = 1;\nconst m = 2;\n"); });

  it("previews the manifest, runs exactly that plan, and refuses after a same-size edit or after staging", async () => {
    const { r, p } = await preview([], {}, INC);
    expect(r.code).toBe(0);
    expect(p.status).toBe("ready");
    expect(p.source.untrackedAdded).toEqual([{ path: "src/new.ts", bytes: 26 }]);
    expect(p.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);

    const text = (await preview(["--include-preview-text"], {}, INC)).p.prompts.opening.text as string;
    asks.length = 0;
    expect((await guarded(p.fingerprint, [], {}, INC)).code).toBe(0);
    expect(asks.slice(0, 3)).toEqual([text, text, text]);
    const rec = await load(savedRuns()[0]);
    expect(rec.artifactSource).toMatchObject({ includeUntracked: true, untrackedAdded: ["src/new.ts"] });

    asks.length = 0;
    w("src/new.ts", "const n = 1;\nconst m = 3;\n"); // same size, one byte changed
    const edited = await guarded(p.fingerprint, [], {}, INC);
    expect(edited.code).toBe(4);
    w("src/new.ts", "const n = 1;\nconst m = 2;\n");
    git("add", "src/new.ts"); // staged: it is now a tracked change, no longer an addition
    const staged = await guarded(p.fingerprint, [], {}, INC);
    expect(staged.code).toBe(4);
    expect(asks).toEqual([]);
    expect(savedRuns()).toHaveLength(1);
  });

  it("leaves the fingerprint of a non-opted-in plan without the new fields", async () => {
    const { p } = await preview();
    expect(p.source.untrackedAdded).toBeUndefined();
    expect(p.source.includeUntracked).toBeUndefined();
  });
});

describe("one capture from a subdirectory", () => {
  const inSub = (members: string[]) => ["review", "--diff", "--context-file", "../contract.md", "--context-file", "../other.md", "--members", members.join(","), "--rounds", "0"];
  const subCwd = () => ({ cwd: join(repo, "sub") });

  it("preview, ordinary run and guarded run send one opening prompt, all from the root", async () => {
    const args = inSub(["claude", "codex", "gemini"]);
    const { p } = await preview(["--include-preview-text"], subCwd(), args);
    const T = p.prompts.opening.text as string;
    expect(p.workspace).toBe(repo);
    expect(p.prompts.opening.kind).toBe("opening");

    const ordinary = await cli(args, subCwd());
    expect(ordinary.code).toBe(0);
    expect(asks.slice(0, 3)).toEqual([T, T, T]);
    expect(rosterCwds.length).toBeGreaterThan(0);
    expect(rosterCwds.every((c) => c === repo)).toBe(true);

    asks.length = 0; rosterCwds.length = 0;
    const g = await guarded(p.fingerprint, [], subCwd(), args);
    expect(g.code).toBe(0);
    expect(asks.slice(0, 3)).toEqual([T, T, T]);
    expect(rosterCwds.every((c) => c === repo)).toBe(true);
  });

  it("solo: the preview's solo prompt is the single ask of the ordinary and the guarded run", async () => {
    const args = inSub(["claude"]);
    const { p } = await preview(["--include-preview-text"], subCwd(), args);
    expect(p.prompts.opening.kind).toBe("solo");
    const T = p.prompts.opening.text as string;
    expect((await cli(args, subCwd())).code).toBe(0);
    expect(asks).toEqual([T]);
    asks.length = 0;
    expect((await guarded(p.fingerprint, [], subCwd(), args)).code).toBe(0);
    expect(asks).toEqual([T]);
  });

  it("a one-byte attachment edit refuses the guarded run with exit 4, no ask and no new record", async () => {
    const args = inSub(["claude", "codex", "gemini"]);
    const { p } = await preview([], subCwd(), args);
    w("contract.md", `contract ${MARK_FILE} one!\n`);
    const before = savedRuns();
    const r = await guarded(p.fingerprint, [], subCwd(), args);
    expect(r.code).toBe(4);
    expect(r.stdout).toBe("");
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual(before);
  });

  it("an ordinary run launched from a subdirectory with no attachments starts its members at the root", async () => {
    const r = await cli(["review", "--diff", ...M3], subCwd());
    expect(r.code).toBe(0);
    expect(rosterCwds.length).toBeGreaterThan(0);
    expect(rosterCwds.every((c) => c === repo)).toBe(true);
  });
});

describe("review call budget CLI", () => {
  const BASE = ["review", "--diff", "--members", "claude,codex,gemini"];
  const R2 = [...BASE, "--rounds", "2", "--deadline", "30"];
  const BUDGET = { maxCalls: 24, maxDebateRounds: 2, byStage: { answer: 3, initialRank: 6, debate: 6, rerank: 6, chairman: 3 } };

  it("preview --json reports the budget, with no ask() and nothing saved", async () => {
    const { r, p } = await preview([], {}, R2);
    expect(r.code).toBe(0);
    expect(p.callBudget).toEqual(BUDGET);
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual([]);
  });

  it("a guarded run with forced retries and chair failure reaches the budget and never passes it", async () => {
    const { p } = await preview([], {}, R2);
    force = true;
    const run = await guarded(p.fingerprint, [], {}, R2);
    expect(run.code).toBe(3);
    expect(asks).toHaveLength(24);
    expect(asks.length).toBeLessThanOrEqual(p.callBudget.maxCalls);
  });

  it("a changed deadline or rounds refuses with exit 4, no new ask() and no new record", async () => {
    const { p } = await preview([], {}, R2);
    const before = savedRuns();
    for (const base of [[...BASE, "--rounds", "2", "--deadline", "31"], [...BASE, "--rounds", "1", "--deadline", "30"]]) {
      const r = await guarded(p.fingerprint, [], {}, base);
      expect(r.code).toBe(4);
      expect(asks).toEqual([]);
      expect(savedRuns()).toEqual(before);
    }
  });

  it("quick fingerprints ignore the default deadline and --rounds", async () => {
    const q = (await preview([], {}, [...BASE, "--quick"])).p.fingerprint;
    expect((await preview([], {}, [...BASE, "--quick", "--deadline", "120"])).p.fingerprint).toBe(q);
    expect((await preview([], {}, [...BASE, "--quick", "--rounds", "3"])).p.fingerprint).toBe(q);
  });

  it("a v1 fingerprint rebuilt from the plan's input is refused with exit 4", async () => {
    const input: ReviewPlanInput = {
      mode: "review", selector: "worktree", paths: [], contextFiles: [], contextCwd: repo, contextFlag: "--context-file", question: "",
      requestedMembers: ["claude", "codex", "gemini"], members: ["claude", "codex", "gemini"], policyDropped: [], policy: null,
      chairman: { mode: "fixed", id: "claude" }, quick: false, rounds: 2, deadlineSec: 30, noSave: false, workspace: repo,
      signal: new AbortController().signal,
    };
    const plan = await prepareReviewPlan(input, deps() as never);
    if (plan.status !== "ready") throw new Error("blocked");
    const { callBudget: _drop, ...rest } = plan.fingerprintInput as Record<string, unknown>;
    const v1 = "sha256:" + createHash("sha256").update(JSON.stringify({ ...rest, v: 1, rounds: 2 })).digest("hex");
    const r = await guarded(v1, [], {}, R2);
    expect(r.code).toBe(4);
    expect(asks).toEqual([]);
    expect(savedRuns()).toEqual([]);
  });

  it("plain --preview prints no budget and probes nothing", async () => {
    let doctorCalls = 0;
    const r = await h.run([...R2, "--preview"], { cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" }, deps: { ...deps(), doctor: async () => { doctorCalls++; return []; } } });
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).not.toMatch(/callBudget|maxCalls/);
    expect(doctorCalls).toBe(0);
    expect(rosterCwds).toEqual([]);
  });
});
