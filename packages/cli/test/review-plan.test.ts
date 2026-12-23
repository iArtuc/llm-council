import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CouncilMember, mockMember } from "@council/engine";
import { CONTEXT_HEADING } from "../src/file-capture.js";
import { BlockedPlan, blockedExit, captureReview, CaptureReviewInput, DIAG_MAX, prepareReviewPlan, PlanDeps, ReviewPlanInput, ReadyPlan } from "../src/review-plan.js";

type RankRow = { units: number; clipped: boolean; headerUnits: number; patchUnits: number; attachmentUnits: number };

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();

let repo: string;
let rosterCalls: number;
let askCalls: number;
let doctorVersion: string;
let doctorOk: boolean;
const w = (p: string, c: string | Buffer) => writeFileSync(join(repo, p), c);
const MARK_PATCH = "PATCH-MARKER-xyz";
const MARK_FILE = "ATTACH-MARKER-xyz";

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "rp-")));
  git(repo, "init", "-q", "-b", "main");
  w("a.ts", "const x = 1;\n"); w("bin.dat", Buffer.from([0, 1, 2]));
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  w("a.ts", `const x = 2; // ${MARK_PATCH}\n`);
  w("contract.md", `contract ${MARK_FILE} one\n`);
  w("other.md", "other doc\n");
  rosterCalls = 0; askCalls = 0; doctorVersion = "1.0"; doctorOk = true;
  vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434");
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); rmSync(repo, { recursive: true, force: true }); });

const deps: PlanDeps = {
  doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: doctorOk, version: doctorVersion, ...(doctorOk ? {} : { error: "down" }) })),
  roster: (ids): CouncilMember[] => { rosterCalls++; return ids.map((id) => mockMember({ id, respond: () => { askCalls++; return "x"; } })); },
};
const input = (over: Partial<ReviewPlanInput> = {}): ReviewPlanInput => ({
  mode: "review", selector: "worktree", paths: [], contextFiles: ["contract.md", "other.md"], contextCwd: repo, contextFlag: "--context-file",
  question: "steer", requestedMembers: ["claude", "codex", "gemini"], members: ["claude", "codex", "gemini"], policyDropped: [], policy: null,
  chairman: { mode: "fixed", id: "claude" }, quick: false, rounds: "auto", deadlineSec: null, noSave: false, workspace: repo,
  signal: new AbortController().signal, ...over,
});
const ready = async (over: Partial<ReviewPlanInput> = {}): Promise<ReadyPlan> => {
  const p = await prepareReviewPlan(input(over), deps);
  if (p.status !== "ready") throw new Error(`blocked: ${JSON.stringify(p.blockers)}`);
  return p;
};
const fp = async (over: Partial<ReviewPlanInput> = {}) => (await ready(over)).fingerprint;

describe("review-plan", () => {
  it("ready plan: fingerprint shape, ordered attachments, limit", async () => {
    const p = await ready();
    expect(p.preview.status).toBe("ready");
    expect(p.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(p.preview.blockers).toEqual([]);
    expect(p.preview.attachments.map((a) => a.path)).toEqual(["contract.md", "other.md"]);
    expect(p.preview.artifact.limit).toBe(24000);
    expect(askCalls).toBe(0);
  });

  it("is stable across two preparations, time and doctor version", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const a = await fp();
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    doctorVersion = "2.0";
    expect(await fp()).toBe(a);
  });

  it("changes with each input that decides what is sent", async () => {
    const base = await fp();
    const seen = new Set<string>([base]);
    const check = async (label: string, change: () => void | Promise<void>, over: Partial<ReviewPlanInput> = {}) => {
      await change();
      const f = await fp(over);
      expect(seen.has(f), label).toBe(false);
      seen.add(f);
    };
    await check("patch", () => w("a.ts", `const x = 3; // ${MARK_PATCH}\n`));
    const afterPatch = await fp();
    seen.add(afterPatch);
    await check("attachment", () => w("contract.md", `contract ${MARK_FILE} two\n`));
    await check("steering", () => {}, { question: "steeR" });
    await check("order", () => {}, { contextFiles: ["other.md", "contract.md"] });
    await check("members", () => {}, { members: ["claude", "codex"] });
    await check("noSave", () => {}, { noSave: true });
    vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434");
    const withLocal = { members: ["local-qwen", "claude", "codex"] };
    const q1 = await fp(withLocal);
    vi.stubEnv("COUNCIL_LOCAL_MODEL", "qwen3:other");
    expect(await fp(withLocal)).not.toBe(q1);
  });

  // Offset arithmetic: the artifact is patch + "\n" + heading + "\n" + frames, so the first body unit of one attachment is at a known place.
  const emojiBody = (patchEnd: number, at: number): string => {
    for (let k = 0; k < 8000; k++) {
      const body = "a".repeat(k) + "😀" + "b".repeat(50);
      const header = `=== FILE "big.md" (${Buffer.byteLength(body)} bytes, ${body.length} chars) ===\n`;
      if (patchEnd + 1 + CONTEXT_HEADING.length + 1 + header.length + k === at) return body;
    }
    throw new Error("no offset");
  };

  it("rank row reports the 8,000-unit clip, surrogate split included", async () => {
    w("big.md", "x");
    const probe = await ready({ contextFiles: ["big.md"] });
    const end = probe.preview.source.patchRange!.end;
    w("big.md", emojiBody(end, 7999));
    const p = await ready({ contextFiles: ["big.md"] });
    const row = p.preview.prompts.stages.find((s) => s.stage === "rank")!.artifact as RankRow;
    const excerpt = p.artifact.slice(0, 8000) + "\n…[truncated]";
    expect(p.artifact.charCodeAt(7999)).toBe(0xd83d); // high surrogate is the last kept unit
    expect(row.units).toBe(excerpt.length);
    expect(row.clipped).toBe(true);
    const { start } = p.preview.source.patchRange!;
    expect(row.headerUnits).toBe(start);
    expect(row.patchUnits).toBe(end - start);
    expect(row.headerUnits + row.patchUnits + row.attachmentUnits).toBe(8000);
  });

  it("rank row counts only the patch range as patch units, the Git header separately", async () => {
    const p = await ready({ contextFiles: [] });
    const row = p.preview.prompts.stages.find((s) => s.stage === "rank")!.artifact as RankRow;
    const { start, end } = p.preview.source.patchRange!;
    expect(start).toBeGreaterThan(0);
    expect(row).toMatchObject({ clipped: false, headerUnits: start, patchUnits: p.preview.source.patch.units, attachmentUnits: 0 });
    expect(row.patchUnits).toBe(end - start);
  });

  it("rank row reports no patch units when the header fills the clip", async () => {
    // Many long --path names make a long Paths header line; the clip then ends before the patch starts.
    const names = Array.from({ length: 36 }, (_, n) => `${String(n).padStart(3, "0")}-${"n".repeat(240)}.txt`);
    for (const f of names) w(f, "same\n");
    git(repo, "add", ...names); git(repo, "commit", "-qm", "long names");
    const p = await ready({ contextFiles: [], paths: ["a.ts", ...names] });
    const { start } = p.preview.source.patchRange!;
    expect(start).toBeGreaterThan(8000);
    const row = p.preview.prompts.stages.find((s) => s.stage === "rank")!.artifact as RankRow;
    expect(row).toMatchObject({ clipped: true, headerUnits: 8000, patchUnits: 0, attachmentUnits: 0 });
  });

  it("blocks a 24,001-unit combined artifact without building a roster", async () => {
    w("big.md", "x");
    const end = (await ready({ contextFiles: ["big.md"] })).preview.source.patchRange!.end;
    let body = "";
    for (let n = 0; n < 24000; n++) {
      const header = `=== FILE "big.md" (${n} bytes, ${n} chars) ===\n`;
      if (end + 1 + CONTEXT_HEADING.length + 1 + header.length + n + 1 === 24001) { body = "a".repeat(n); break; }
    }
    w("big.md", body);
    rosterCalls = 0;
    const p = await prepareReviewPlan(input({ contextFiles: ["big.md"] }), deps);
    expect(p.status).toBe("blocked");
    expect(p.fingerprint).toBeNull();
    expect(p.preview.fingerprint).toBeNull();
    expect(p.blockers.map((b) => b.code)).toEqual(["DIFF_TOO_LARGE"]);
    expect(p.blockers[0].message).toContain("24001");
    expect(p.preview.artifact.units).toBe(24001);
    expect(p.preview.artifact.bytes).toBe(24001);
    expect(rosterCalls).toBe(0);
  });

  it("an over-limit diff still reports its known artifact size", async () => {
    w("a.ts", `const x = 2; // ${MARK_PATCH}\n` + "y".repeat(25000) + "é\n");
    const p = await prepareReviewPlan(input({ contextFiles: [] }), deps);
    expect(p.blockers.map((b) => b.code)).toEqual(["DIFF_TOO_LARGE"]);
    expect(p.preview.artifact.units).toBeGreaterThan(24000);
    expect(p.preview.artifact.bytes).toBe(p.preview.artifact.units! + 1);
    expect(p.preview.source.patch.units).toBeGreaterThan(25000);
  });

  it("a failed private pin is a typed no-usable-roster blocker, not a policy refusal", async () => {
    const pinDeps: PlanDeps = { ...deps, localOllama: { verify: async () => { throw new Error("model qwen3.5:27b is not installed"); }, roster: () => { rosterCalls++; return []; } } };
    const p = await prepareReviewPlan(input({
      members: ["local-qwen"], requestedMembers: ["local-qwen"], policy: { localOnly: true }, localEndpoint: { host: "127.0.0.1", port: 11434 }, contextFiles: [],
    }), pinDeps);
    expect(p.blockers.map((b) => b.code)).toEqual(["NO_USABLE_MEMBERS"]);
    expect(p.blockers[0].message).toContain("qwen3.5:27b is not installed");
    expect(p.preview.members.skipped).toEqual([{ memberId: "local-qwen", reason: expect.stringContaining("qwen3.5:27b is not installed") }]);
    expect(blockedExit(p as BlockedPlan)).toBe(1);
    expect(rosterCalls).toBe(0);
  });

  it("bounds each preview diagnostic to one short line, keeping the plan's own reasons intact", async () => {
    const huge = "probe failed\n" + "z".repeat(150_000);
    const mixed: PlanDeps = { ...deps, doctor: async (ids) => ids.map((memberId) => (memberId === "claude" ? { memberId, ok: true } : { memberId, ok: false, error: huge })) };
    const p = await prepareReviewPlan(input(), mixed);
    expect(p.status).toBe("ready");
    for (const s of p.preview.members.skipped) {
      expect(s.reason.length).toBeLessThanOrEqual(DIAG_MAX);
      expect(s.reason).not.toMatch(/[\r\n]/);
      expect(s.reason.startsWith("probe failed z")).toBe(true);
    }
    expect((p as ReadyPlan).skippedMembers[0].reason).toBe(huge);
    const none = await prepareReviewPlan(input(), { ...deps, doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: huge })) });
    expect(none.blockers[0].code).toBe("NO_USABLE_MEMBERS");
    expect(none.blockers[0].message.length).toBeLessThan(4 * (DIAG_MAX + 40));
  });

  it("blocks a binary-only patch and an all-failing roster", async () => {
    w("a.ts", "const x = 1;\n"); w("bin.dat", Buffer.from([0, 9, 9, 9]));
    const bin = await prepareReviewPlan(input({ contextFiles: [] }), deps);
    expect(bin.blockers.map((b) => b.code)).toEqual(["NO_TEXT_HUNKS"]);
    w("a.ts", "const x = 2;\n"); w("bin.dat", Buffer.from([0, 1, 2]));
    doctorOk = false;
    const none = await prepareReviewPlan(input(), deps);
    expect(none.blockers.map((b) => b.code)).toEqual(["NO_USABLE_MEMBERS"]);
    expect(none.preview.members.skipped.map((s) => s.memberId).sort()).toEqual(["claude", "codex", "gemini"]);
  });

  it("rejects with an AbortError when the signal is aborted, building no roster", async () => {
    const ac = new AbortController(); ac.abort();
    await expect(prepareReviewPlan(input({ signal: ac.signal }), deps)).rejects.toMatchObject({ name: "AbortError" });
    expect(rosterCalls).toBe(0);
  });

  it("puts artifact text only in prompts.opening.text, and only on request", async () => {
    const plain = await ready();
    expect(JSON.stringify(plain.preview)).not.toContain(MARK_PATCH);
    expect(JSON.stringify(plain.preview)).not.toContain(MARK_FILE);
    const withText = await ready({ includePreviewText: true });
    const { text, ...rest } = withText.preview.prompts.opening!;
    expect(JSON.stringify({ ...withText.preview, prompts: { ...withText.preview.prompts, opening: rest } })).not.toContain(MARK_PATCH);
    expect(text).toContain(MARK_PATCH);
    expect(text).toContain(MARK_FILE);
    expect(withText.fingerprint).toBe(plain.fingerprint);
  });
});

describe("review-plan call budget", () => {
  const three = { requestedMembers: ["claude", "codex", "gemini"], members: ["claude", "codex", "gemini"] };
  const only = (ids: string[]) => ({ requestedMembers: ids, members: ids });
  const BUDGET_KEYS = ["answer", "initialRank", "debate", "rerank", "chairman"];

  it("three usable stubs, two rounds, 30 s: effective rounds and the full budget", async () => {
    const p = await ready({ ...three, rounds: 2, deadlineSec: 30 });
    expect(p.preview.shape).toBe("full");
    expect(p.preview.rounds).toBe(2);
    expect(p.preview.deadlineSec).toBe(30);
    expect(p.preview.callBudget).toEqual({ maxCalls: 24, maxDebateRounds: 2, byStage: { answer: 3, initialRank: 6, debate: 6, rerank: 6, chairman: 3 } });
    expect(Object.keys(p.preview.callBudget!.byStage).sort()).toEqual([...BUDGET_KEYS].sort());
    expect(p.rounds).toBe(p.preview.rounds);
    expect(p.fingerprintInput.v).toBe(2);
  });

  it("a doctor-skipped member leaves two effective members: rounds 0, 4 calls", async () => {
    const skipGemini: PlanDeps = { ...deps, doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: memberId !== "gemini", version: "1.0" })) };
    const p = await prepareReviewPlan(input({ requestedMembers: ["claude", "codex", "codex", "gemini"], members: ["claude", "codex", "codex", "gemini"] }), skipGemini);
    if (p.status !== "ready") throw new Error("blocked");
    expect(p.preview.members.effective.map((m) => m.id)).toEqual(["claude", "codex"]);
    expect(p.preview.shape).toBe("full");
    expect(p.preview.rounds).toBe(0);
    expect(p.preview.callBudget).toEqual({ maxCalls: 4, maxDebateRounds: 0, byStage: { answer: 2, initialRank: 0, debate: 0, rerank: 0, chairman: 2 } });
  });

  it("counts only the members that survive the workspace policy", async () => {
    const p = await ready({ requestedMembers: ["claude", "codex", "gemini"], members: ["claude", "codex"], policyDropped: ["gemini"] });
    expect(p.preview.callBudget!.maxCalls).toBe(4);
  });

  it("one usable member is solo with one call", async () => {
    const p = await ready({ ...only(["claude"]), rounds: 2 });
    expect(p.preview.shape).toBe("solo");
    expect(p.preview.rounds).toBe(0);
    expect(p.preview.callBudget!.maxCalls).toBe(1);
  });

  it("quick with three usable: answers plus one chair", async () => {
    const p = await ready({ quick: true, deadlineSec: 120, rounds: 3 });
    expect(p.preview.shape).toBe("quick");
    expect(p.preview.rounds).toBe(0);
    expect(p.preview.callBudget).toMatchObject({ maxCalls: 4, byStage: { answer: 3, chairman: 1 } });
  });

  it("blocked plans carry no shape and no budget", async () => {
    w("a.ts", "const x = 1;\n"); w("bin.dat", Buffer.from([0, 9, 9, 9]));
    const bin = await prepareReviewPlan(input({ contextFiles: [] }), deps);
    expect(bin.preview.callBudget).toBeNull();
    expect(bin.preview.shape).toBeNull();
    w("a.ts", "const x = 2;\n"); w("bin.dat", Buffer.from([0, 1, 2]));
    doctorOk = false;
    const none = await prepareReviewPlan(input(), deps);
    expect(none.blockers[0].code).toBe("NO_USABLE_MEMBERS");
    expect(none.preview.callBudget).toBeNull();
    expect(none.preview.shape).toBeNull();
  });

  it("fingerprint: equal where the effective plan is equal", async () => {
    expect(await fp({ quick: true, deadlineSec: 120, rounds: 0 })).toBe(await fp({ quick: true, deadlineSec: 120, rounds: 3 }));
    expect(await fp({ ...only(["claude", "codex"]), rounds: "auto" })).toBe(await fp({ ...only(["claude", "codex"]), rounds: 2 }));
  });

  it("fingerprint: differs where the budget, deadline or reserve differs", async () => {
    expect(await fp({ rounds: "auto" })).not.toBe(await fp({ rounds: 1 }));
    expect(await fp({ deadlineSec: 30 })).not.toBe(await fp({ deadlineSec: 31 }));
    expect(await fp({ quick: true, deadlineSec: 120, chairReserve: 10 })).not.toBe(await fp({ quick: true, deadlineSec: 120, chairReserve: 20 }));
  });
});

describe("captureReview", () => {
  const cin = (over: Partial<CaptureReviewInput> = {}): CaptureReviewInput => ({
    workspace: repo, selector: "worktree", paths: [], contextFiles: [], contextCwd: repo, contextFlag: "--context-file", ...over,
  });
  const cap = (over: Partial<CaptureReviewInput> = {}) => captureReview(cin(over), new AbortController().signal);
  const HUNK_BODY = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const restoreA = () => w("a.ts", "const x = 1;\n");

  it("mixed text edit plus a new binary file is ready; findingsPatch is the exact patch slice and keeps the binary line", async () => {
    w("bin2.dat", Buffer.from([0, 7, 7, 7]));
    git(repo, "add", "bin2.dat");
    const r = await cap();
    if (r.status !== "ready") throw new Error(`blocked: ${r.message}`);
    const range = r.artifactSource.patchRange!;
    expect(r.findingsPatch).toBe(r.artifact.slice(range.start, range.end));
    expect(r.findingsPatch).toContain("Binary files");
    expect(r.findingsPatch).toContain("bin2.dat");
    expect(r.findingsPatch).toContain(MARK_PATCH);
    expect(r.contextFiles).toBe(false);
  });

  it("a binary-only patch is NO_TEXT_HUNKS even when an attachment body is a full hunk", async () => {
    restoreA(); w("bin.dat", Buffer.from([0, 9, 9, 9]));
    w("hunk.md", HUNK_BODY);
    const r = await cap({ contextFiles: ["hunk.md"] });
    expect(r).toMatchObject({ status: "blocked", code: "NO_TEXT_HUNKS", message: "the diff has no reviewable text hunks" });
  });

  it("a chmod-only change is NO_TEXT_HUNKS", async () => {
    restoreA();
    execFileSync("chmod", ["+x", join(repo, "a.ts")]);
    expect(await cap()).toMatchObject({ status: "blocked", code: "NO_TEXT_HUNKS" });
  });

  it("a pure rename (staged) is NO_TEXT_HUNKS", async () => {
    restoreA();
    git(repo, "mv", "a.ts", "b.ts");
    expect(await cap({ selector: "staged" })).toMatchObject({ status: "blocked", code: "NO_TEXT_HUNKS" });
  });

  it("a lone empty untracked file is NO_TEXT_HUNKS; with a non-empty one it is ready and both additions are listed with sizes", async () => {
    w("e.txt", "");
    expect(await cap({ includeUntracked: true, paths: ["e.txt"] })).toMatchObject({ status: "blocked", code: "NO_TEXT_HUNKS" });
    w("n.txt", "hello\n");
    const r = await cap({ includeUntracked: true, paths: ["e.txt", "n.txt"] });
    if (r.status !== "ready") throw new Error(`blocked: ${r.message}`);
    expect(r.artifactSource.untrackedAdded).toEqual(["e.txt", "n.txt"]);
    expect(r.diff.additions).toEqual([{ path: "e.txt", bytes: 0 }, { path: "n.txt", bytes: 6 }]);
  });

  it("24,000 units is ready and 24,001 is DIFF_TOO_LARGE, with no doctor or roster call", async () => {
    w("big.md", "x");
    const end = (await ready({ contextFiles: ["big.md"] })).preview.source.patchRange!.end;
    const bodyFor = (total: number) => {
      for (let n = 0; n < 24000; n++) {
        const header = `=== FILE "big.md" (${n} bytes, ${n} chars) ===\n`;
        if (end + 1 + CONTEXT_HEADING.length + 1 + header.length + n + 1 === total) return "a".repeat(n);
      }
      throw new Error("no body fits");
    };
    rosterCalls = 0;
    w("big.md", bodyFor(24000));
    const ok = await cap({ contextFiles: ["big.md"] });
    expect(ok.status).toBe("ready");
    w("big.md", bodyFor(24001));
    const over = await cap({ contextFiles: ["big.md"] });
    expect(over).toMatchObject({ status: "blocked", code: "DIFF_TOO_LARGE" });
    expect(rosterCalls).toBe(0);
  });

  it("the plan built on it keeps the fingerprint of the same inputs", async () => {
    const a = await fp();
    expect(await fp()).toBe(a);
  });

  it("a failed private pin's blocked plan carries the raw pin text and no skipped list", async () => {
    const pinDeps: PlanDeps = { ...deps, localOllama: { verify: async () => { throw new Error("model qwen3.5:27b is not installed"); }, roster: () => [] } };
    const p = await prepareReviewPlan(input({
      members: ["local-qwen"], requestedMembers: ["local-qwen"], policy: { localOnly: true }, localEndpoint: { host: "127.0.0.1", port: 11434 }, contextFiles: [],
    }), pinDeps) as BlockedPlan;
    expect(p.pin).toBe("Workspace policy could not verify local Ollama (model qwen3.5:27b is not installed)");
    expect(p.blockers[0].code).toBe("NO_USABLE_MEMBERS");
  });

  it("a plan with no usable CLI keeps the untruncated skipped list beside the preview", async () => {
    const huge = "probe failed\n" + "z".repeat(1000);
    const p = await prepareReviewPlan(input(), { ...deps, doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: huge })) }) as BlockedPlan;
    expect(p.skipped!.map((x) => x.reason)).toEqual([huge, huge, huge]);
  });

  it("onCapture sees the capture before preflight, blocked ones included", async () => {
    const seen: string[] = [];
    await prepareReviewPlan(input({ onCapture: (c) => { seen.push(`${c.status}:${rosterCalls}`); } }), deps);
    restoreA(); w("bin.dat", Buffer.from([0, 9, 9, 9]));
    await prepareReviewPlan(input({ contextFiles: [], onCapture: (c) => { seen.push(c.status); } }), deps);
    expect(seen).toEqual(["ready:0", "blocked"]);
  });
});
