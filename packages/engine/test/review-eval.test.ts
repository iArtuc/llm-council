import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseReviewSuite, scoreFindings, runReviewEval, renderReviewEvalMarkdown, summarizeReviewEval, REVIEW_EVAL_QUESTION,
  reviewEvalBudgets, formatReviewBudgets, armFailures, strictBreaches,
  ReviewDefect, ReviewFixture,
} from "../src/review-eval.js";
import { parseUnifiedDiff, extractFindings } from "../src/findings.js";
import { MODES, reviewSoloPrompt } from "../src/modes.js";
import { dryRunMember, mockMember } from "../src/adapters/mock.js";
import { AskOptions, CouncilMember, Finding, MemberError } from "../src/types.js";

const DIR = resolve(__dirname, "../../../evals/review");
const bundled = () => {
  const manifest = JSON.parse(readFileSync(resolve(DIR, "manifest.json"), "utf8"));
  const read = (f: string) => { try { return readFileSync(resolve(DIR, f), "utf8"); } catch { return undefined; } };
  return { manifest, suite: parseReviewSuite(manifest, read), read };
};

const PATCH = [
  "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,4 +1,7 @@",
  " one", "+two", "+three", "+four", "+five", "-gone", " six", " seven",
  "@@ -40,2 +9,3 @@", " x", "+y", " z",
  "diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -5,2 +5,3 @@", " p", "+q", " r",
].join("\n") + "\n";
const files = parseUnifiedDiff(PATCH);
const man = (fixtures: unknown[]) => ({ version: 1, fixtures });
const okDefect = (over: Record<string, unknown> = {}) => ({ id: "d-1", description: "desc", accept: ["bug"], anchors: [{ path: "a.ts", side: "new", line: 3 }], ...over });
const read = () => PATCH;

describe("parseReviewSuite", () => {
  it("scores two correct answers live models gave: \"inversion\" (r05) and the new-side line beside a deletion (r07)", () => {
    const fx = (id: string) => bundled().suite.fixtures.find((f) => f.id === id)!;
    const f = (over: Partial<Finding>): Finding => ({ path: "", line: 0, side: "new", severity: "blocker", title: "", evidence: "", impact: "", ...over });
    const r05 = fx("r05"), r07 = fx("r07");
    expect(scoreFindings([f({ path: "src/tokens.ts", line: 12, title: "Logical Inversion in Expiration Check" })], r05.defects, r05.files)).toMatchObject({ tp: 1, fp: 0, fn: 0 });
    expect(scoreFindings([f({ path: "src/runner.ts", line: 19, title: "Connection leak: pool.release(conn) removed" })], r07.defects, r07.files)).toMatchObject({ tp: 1, fp: 0, fn: 0 });
    expect(scoreFindings([f({ path: "src/runner.ts", line: 18, title: "Raw query errors surface after cleanup completes" })], r07.defects, r07.files)).toMatchObject({ tp: 0, fp: 1, fn: 1 });
  });

  it("parses the harder set: real bugs from this repo's history, 8 defective, 4 clean, 22 defects", () => {
    const hard = bundled().suite.fixtures.filter((f) => f.id.startsWith("h"));
    expect(hard).toHaveLength(12);
    expect(hard.filter((f) => f.defects.length === 0)).toHaveLength(4);
    expect(hard.flatMap((f) => f.defects)).toHaveLength(22);
    for (const f of hard) expect(f.patch.length).toBeLessThan(24_000);
  });

  it("parses the bundled suite: 12 fixtures, 8 defective, 4 clean, 9 defects", () => {
    const suite = { fixtures: bundled().suite.fixtures.filter((f) => f.id.startsWith("r")) };
    expect(suite.fixtures).toHaveLength(12);
    expect(suite.fixtures.filter((f) => f.defects.length > 0)).toHaveLength(8);
    expect(suite.fixtures.filter((f) => f.defects.length === 0)).toHaveLength(4);
    expect(suite.fixtures.flatMap((f) => f.defects)).toHaveLength(9);
    for (const f of suite.fixtures) expect(f.patch.split("\n").length).toBeLessThan(60);
    const r07 = suite.fixtures.find((f) => f.id === "r07")!;
    expect(r07.defects[0].anchors[0].side).toBe("old");
    const r08 = suite.fixtures.find((f) => f.id === "r08")!;
    expect(r08.defects).toHaveLength(2);
    expect(new Set(r08.defects.map((d) => d.anchors[0].path)).size).toBe(2);
  });

  it("keeps labels out of the patch text", () => {
    const { suite } = bundled();
    for (const f of suite.fixtures) for (const d of f.defects) {
      expect(f.patch).not.toContain(d.id);
      expect(f.patch).not.toContain(d.description);
    }
  });

  it("rejects bad manifests with a message naming the problem", () => {
    expect(() => parseReviewSuite({ version: 2, fixtures: [] }, read)).toThrow(/version/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [] }, { id: "f1", defects: [] }]), read)).toThrow(/duplicate/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [okDefect({ id: "f1" })] }]), read)).toThrow(/duplicate/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [] }]), () => undefined)).toThrow(/missing patch/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [] }]), () => "not a diff\n")).toThrow(/no files/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [okDefect({ accept: [] })] }]), read)).toThrow(/accept/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [okDefect({ anchors: [] })] }]), read)).toThrow(/anchors/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [okDefect({ anchors: [{ path: "a.ts", side: "both", line: 3 }] })] }]), read)).toThrow(/side/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [okDefect({ anchors: [{ path: "a.ts", side: "new", line: 3, tolerance: 3 }] })] }]), read)).toThrow(/tolerance/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [okDefect({ anchors: [{ path: "a.ts", side: "new", line: 30 }] })] }]), read)).toThrow(/not in a hunk/);
    expect(() => parseReviewSuite(man([{ id: "f1", defects: [okDefect({ anchors: [{ path: "a.ts", side: "old", line: 40, tolerance: 2 }] })] }]), read)).not.toThrow();
  });

  it("validates the id before readPatch is called", () => {
    const spy = vi.fn(read);
    expect(() => parseReviewSuite(man([{ id: "../x", defects: [] }]), spy)).toThrow(/id/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("scoreFindings", () => {
  const D = (over: Partial<ReviewDefect> = {}): ReviewDefect => ({ id: "d1", description: "d", accept: ["off by one"], anchors: [{ path: "a.ts", side: "new", line: 3, tolerance: 0 }], ...over });
  const F = (over: Partial<Finding> = {}): Finding => ({ path: "a.ts", line: 3, side: "new", severity: "major", title: "Off  by ONE bug", evidence: "x", impact: "i", ...over });
  const tot = (s: { tp: number; fp: number; fn: number }) => ({ tp: s.tp, fp: s.fp, fn: s.fn });
  const tol = (n: number, line = 3) => D({ anchors: [{ path: "a.ts", side: "new", line, tolerance: n }] });

  it("exact totals", () => {
    expect(tot(scoreFindings([F()], [D()], files))).toEqual({ tp: 1, fp: 0, fn: 0 });
    expect(tot(scoreFindings([F({ line: 5 })], [tol(2)], files))).toEqual({ tp: 1, fp: 0, fn: 0 });
    expect(tot(scoreFindings([F({ line: 5 })], [tol(1)], files))).toEqual({ tp: 0, fp: 1, fn: 1 });
    // line 9 is within tolerance of 7 but in another hunk
    expect(tot(scoreFindings([F({ line: 9 })], [tol(2, 7)], files))).toEqual({ tp: 0, fp: 1, fn: 1 });
    expect(tot(scoreFindings([F({ path: "b.ts" })], [D()], files))).toEqual({ tp: 0, fp: 1, fn: 1 });
    const old = D({ anchors: [{ path: "a.ts", side: "old", line: 2, tolerance: 0 }] });
    expect(tot(scoreFindings([F({ line: 2, side: "new" })], [old], files))).toEqual({ tp: 0, fp: 1, fn: 1 });
    expect(tot(scoreFindings([F({ line: 2, side: "old" })], [old], files))).toEqual({ tp: 1, fp: 0, fn: 0 });
    expect(tot(scoreFindings([F({ title: "unrelated" })], [D()], files))).toEqual({ tp: 0, fp: 1, fn: 1 });
    expect(tot(scoreFindings([F({ title: "x", impact: "This is an  OFF   BY one thing" })], [D()], files))).toEqual({ tp: 1, fp: 0, fn: 0 });
    expect(tot(scoreFindings([F(), F({ title: "another off by one" })], [D()], files))).toEqual({ tp: 1, fp: 1, fn: 0 });
    expect(tot(scoreFindings([], [D(), D({ id: "d2" })], files))).toEqual({ tp: 0, fp: 0, fn: 2 });
    expect(tot(scoreFindings([F()], [], files))).toEqual({ tp: 0, fp: 1, fn: 0 });
  });

  it("scores the two-defect, two-file patch", () => {
    const ds = [
      D({ id: "da", accept: ["alpha"] }),
      D({ id: "db", accept: ["beta"], anchors: [{ path: "b.ts", side: "new", line: 6, tolerance: 0 }] }),
    ];
    const fa = F({ title: "alpha" }), fb = F({ title: "beta", path: "b.ts", line: 6 });
    expect(tot(scoreFindings([fa, fb], ds, files))).toEqual({ tp: 2, fp: 0, fn: 0 });
    expect(tot(scoreFindings([fa], ds, files))).toEqual({ tp: 1, fp: 0, fn: 1 });
  });

  it("takes a maximum assignment, not a greedy one", () => {
    const d1 = D({ id: "D1", accept: ["bug"], anchors: [{ path: "a.ts", side: "new", line: 3, tolerance: 2 }] });
    const d2 = D({ id: "D2", accept: ["bug"], anchors: [{ path: "a.ts", side: "new", line: 5, tolerance: 1 }] });
    const s = scoreFindings([F({ line: 4, title: "bug" }), F({ line: 2, title: "bug" })], [d1, d2], files);
    expect(tot(s)).toEqual({ tp: 2, fp: 0, fn: 0 });
    expect(s.matches).toEqual([{ finding: 0, defect: "D2" }, { finding: 1, defect: "D1" }]);
  });
});

describe("review prompts and the dry-run member", () => {
  const collect = async (m: CouncilMember, prompt: string) => {
    let s = "";
    for await (const c of m.ask(prompt, new AbortController().signal)) s += c;
    return s;
  };
  it("answers the solo prompt with prose and an empty findings block", async () => {
    const ex = extractFindings(await collect(dryRunMember("claude"), reviewSoloPrompt("Q?", "PATCH")));
    expect(ex.prose.trim()).not.toBe("");
    expect(ex.findings).toEqual([]);
    expect(ex.parseError).toBeUndefined();
  });
  it("answers a git-diff chairman prompt with the chair prose and an empty block", async () => {
    const view = { answers: [{ label: "A", text: "a" }], critiquesByLabel: {}, disagreement: "low" as const, note: "n" };
    const ex = extractFindings(await collect(dryRunMember("claude"), MODES.review.chairman("Q?", view, "ART", "git-diff")));
    expect(ex.prose).toMatch(/^VERDICT \(dry run/);
    expect(ex.findings).toEqual([]);
    expect(ex.parseError).toBeUndefined();
  });
});

// ---- runReviewEval ----
const slug = (i: number) => `sentinel-fx-${i}`;
function suiteOf(n: number, defective = true): ReviewFixture[] {
  return parseReviewSuite(man(Array.from({ length: n }, (_, i) => ({
    id: slug(i), defects: defective ? [okDefect({ id: `sentinel-defect-${i}`, description: `SENTINEL-DESC-${i}`, accept: [`sentinel-accept-${i}`] })] : [],
  }))), read).fixtures;
}
const QUICK = { deadlineSec: 120, chairReserveSec: 30 };
const armOf = (msg: string) => msg.match(/: (\w+)…$/)![1];

/** A roster of dry-run members; `tweak` may replace a member's behaviour given the current arm. */
function roster(tweak: (id: string, cur: () => string, dry: CouncilMember) => CouncilMember | undefined = () => undefined) {
  const state = { arm: "", prompts: [] as Array<{ arm: string; id: string; prompt: string }>, arms: [] as string[], msgs: [] as string[] };
  const cur = () => state.arm;
  const members = ["claude", "codex", "gemini"].map((id) => {
    const dry = dryRunMember(id);
    const base: CouncilMember = { ...dry, async *ask(p, s, o) { state.prompts.push({ arm: state.arm, id, prompt: p }); yield* dry.ask(p, s, o); } };
    const custom = tweak(id, cur, base);
    return custom ?? base;
  });
  const onProgress = (m: string) => { state.arm = armOf(m); state.arms.push(state.arm); state.msgs.push(m); };
  return { members, state, onProgress };
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const hang = (s: AbortSignal, id: string) => new Promise<void>((_r, rej) => s.addEventListener("abort", () => rej(new MemberError(id, "cancelled", "aborted")), { once: true }));
afterEach(() => { vi.useRealTimers(); });

describe("runReviewEval", () => {
  it("gives every arm the identical patch and never a label", async () => {
    const fixtures = suiteOf(1);
    const r = roster();
    await runReviewEval({ fixtures, members: r.members, quick: QUICK, timeoutMs: 5000, onProgress: r.onProgress });
    for (const p of r.state.prompts) {
      expect(p.prompt).toContain(fixtures[0].patch.trimEnd());
      expect(p.prompt).not.toMatch(/sentinel/i);
    }
    const by = (arm: string) => r.state.prompts.filter((p) => p.arm === arm);
    expect(by("quick").some((p) => p.prompt.includes('"ranking"'))).toBe(false);
    expect(by("full").some((p) => p.prompt.includes('"ranking"'))).toBe(true);
    expect(by("solo")).toHaveLength(1);
    expect(by("solo")[0].prompt).toBe(reviewSoloPrompt(REVIEW_EVAL_QUESTION, fixtures[0].patch));
  });

  it("rotates the first arm across fixtures", async () => {
    const r = roster();
    await runReviewEval({ fixtures: suiteOf(3), members: r.members, quick: QUICK, timeoutMs: 5000, onProgress: r.onProgress });
    expect(r.state.arms).toEqual(["quick", "full", "solo", "full", "solo", "quick", "solo", "quick", "full"]);
    expect(r.state.msgs[0]).toMatch(/^\[1\/3\] /);
  });

  it("derives the answer cutoff from the deadline and the reserve", async () => {
    const run = (chairReserveSec: number) => runReviewEval({ fixtures: suiteOf(1), members: roster().members, quick: { deadlineSec: 120, chairReserveSec }, timeoutMs: 5000, now: () => 0 });
    expect((await run(30)).fixtures[0].arms.quick.budget).toEqual({ deadlineSec: 120, chairReserveSec: 30, answerCutoffMs: 90000 });
    expect((await run(50)).fixtures[0].arms.quick.budget!.answerCutoffMs).toBe(70000);
  });

  it("counts a started cutoff as a call and a queued cancellation as none", async () => {
    vi.useFakeTimers();
    const dispatched: string[] = [];
    const r = roster((id, cur, dry) => id === "claude" ? undefined : {
      ...dry, concurrencyGroup: "g",
      async *ask(p, s, o) {
        dispatched.push(`${cur()}:${id}`);
        if (cur() === "quick") await hang(s, id);
        yield* dry.ask(p, s, o);
      },
    });
    const p = runReviewEval({ fixtures: suiteOf(1), members: r.members, quick: QUICK, timeoutMs: 600000, now: () => Date.now(), onProgress: r.onProgress });
    await vi.advanceTimersByTimeAsync(95_000);
    const res = await p;
    const q = res.fixtures[0].arms.quick;
    expect(dispatched.filter((d) => d.startsWith("quick:"))).toEqual(["quick:codex"]);
    expect(q.calls).toBe(2); // claude + the cut-off codex; gemini never dispatched
    expect(q.cutoffMembers).toEqual(expect.arrayContaining(["codex", "gemini"]));
    expect(q.outcome).toBe("single_member");
  });

  it("counts a rank retry and a chair fallback", async () => {
    const baseline = await runReviewEval({ fixtures: suiteOf(1), members: roster().members, quick: QUICK, timeoutMs: 5000 });
    const full0 = baseline.fixtures[0].arms.full.calls;
    expect(full0).toBe(7); // 3 answers + 3 ranks + 1 chair

    let bad = 0;
    const retry = roster((id, cur, dry) => id !== "claude" ? undefined : {
      ...dry, async *ask(p, s, o) { if (cur() === "full" && p.includes('"ranking"') && bad++ === 0) { yield "garbage"; return; } yield* dry.ask(p, s, o); },
    });
    const a = await runReviewEval({ fixtures: suiteOf(1), members: retry.members, quick: QUICK, timeoutMs: 5000, onProgress: retry.onProgress });
    expect(a.fixtures[0].arms.full.calls).toBe(full0 + 1);

    const fb = roster((id, cur, dry) => id !== "claude" ? undefined : {
      ...dry, async *ask(p, s, o) { if (cur() === "full" && /chairman/i.test(p)) throw new MemberError(id, "exit", "boom"); yield* dry.ask(p, s, o); },
    });
    const b = await runReviewEval({ fixtures: suiteOf(1), members: fb.members, quick: QUICK, timeoutMs: 5000, onProgress: fb.onProgress });
    expect(b.fixtures[0].arms.full.outcome).toBe("verdict");
    expect(b.fixtures[0].arms.full.calls).toBe(full0 + 1);
  });

  it("measures wall time, not summed member time", async () => {
    vi.useFakeTimers();
    const r = roster((id, _c, dry) => ({ ...dry, async *ask(p, s, o) { await sleep(1000); yield* dry.ask(p, s, o); } }));
    const p = runReviewEval({ fixtures: suiteOf(1), members: r.members, quick: QUICK, timeoutMs: 600000, now: () => Date.now(), onProgress: r.onProgress });
    await vi.runAllTimersAsync();
    const res = await p;
    expect(res.fixtures[0].arms.quick.wallMs).toBe(2000);
  });

  it("scores a chair reply without a findings block as a parse error, not a clean pass", async () => {
    const r = roster((id, _c, dry) => id !== "claude" ? undefined : {
      ...dry, async *ask(p, s, o) { if (/chairman/i.test(p)) { yield "VERDICT no block here"; return; } yield* dry.ask(p, s, o); },
    });
    const fixtures = [...suiteOf(1), ...parseReviewSuite(man([{ id: "clean-1", defects: [] }]), read).fixtures];
    const res = await runReviewEval({ fixtures, members: r.members, quick: QUICK, timeoutMs: 5000 });
    const q0 = res.fixtures[0].arms.quick;
    expect(q0).toMatchObject({ findingsStatus: "parse_error", verdict: true, tp: 0, fp: 0, fn: 1 });
    expect(res.fixtures[1].arms.quick).toMatchObject({ findingsStatus: "parse_error", cleanPass: false });
    expect(res.summary.quick.parseFailures).toBe(2);
  });

  it("passes a clean fixture with a valid empty block", async () => {
    const res = await runReviewEval({ fixtures: suiteOf(1, false), members: roster().members, quick: QUICK, timeoutMs: 5000 });
    for (const a of ["quick", "full", "solo"] as const) expect(res.fixtures[0].arms[a]).toMatchObject({ cleanPass: true, findingsStatus: "ok" });
    expect(res.summary.quick.cleanPassRate).toBe(1);
  });

  for (const [name, block] of [["a null finding", '{"findings": [null]}'], ["an ungrounded finding", '{"findings": [{"path": "nowhere.ts", "line": 1, "side": "new", "severity": "major", "title": "t", "evidence": "x", "impact": "i"}]}']]) {
    it(`does not credit a clean pass when validation dropped ${name}`, async () => {
      const r = roster((id, _c, dry) => id !== "claude" ? undefined : {
        ...dry, async *ask(p, s, o) { if (p.includes("Cite only lines that appear in the diff.")) { yield `VERDICT prose\n\n\`\`\`json\n${block}\n\`\`\``; return; } yield* dry.ask(p, s, o); },
      });
      const res = await runReviewEval({ fixtures: suiteOf(1, false), members: r.members, quick: QUICK, timeoutMs: 5000 });
      for (const a of ["quick", "full", "solo"] as const) expect(res.fixtures[0].arms[a]).toMatchObject({ findingsStatus: "ok", dropped: 1, cleanPass: false });
    });
  }

  it("an all-rejected defect arm scores nothing retained, misses every label and is no strict breach", async () => {
    const off = '{"findings": [{"path": "nowhere.ts", "line": 1, "side": "new", "severity": "major", "title": "t", "evidence": "x", "impact": "i"}]}';
    const r = roster((id, _c, dry) => id !== "claude" ? undefined : {
      ...dry, async *ask(p, s, o) { if (p.includes("Cite only lines that appear in the diff.")) { yield `VERDICT prose\n\n\`\`\`json\n${off}\n\`\`\``; return; } yield* dry.ask(p, s, o); },
    });
    const res = await runReviewEval({ fixtures: suiteOf(1), members: r.members, quick: QUICK, timeoutMs: 5000 });
    for (const a of ["quick", "full", "solo"] as const) {
      const arm = res.fixtures[0].arms[a];
      expect(arm).toMatchObject({ findingsStatus: "ok", dropped: 1, tp: 0, fp: 0, fn: 1 });
      expect("cleanPass" in arm).toBe(false);
    }
    expect(strictBreaches(res)).toEqual([]);
  });

  it("scores retained findings of a mixed arm: one match is a tp, the off-patch one only counts as dropped", async () => {
    const good = { path: "a.ts", line: 3, side: "new", severity: "major", title: "sentinel-accept-0 bug", evidence: "three", impact: "x" };
    const off = { path: "nowhere.ts", line: 1, side: "new", severity: "major", title: "t", evidence: "x", impact: "i" };
    const block = JSON.stringify({ findings: [good, off] });
    const r = roster((id, _c, dry) => id !== "claude" ? undefined : {
      ...dry, async *ask(p, s, o) { if (p.includes("Cite only lines that appear in the diff.") || /chairman/i.test(p)) { yield `VERDICT prose\n\n\`\`\`json\n${block}\n\`\`\``; return; } yield* dry.ask(p, s, o); },
    });
    const res = await runReviewEval({ fixtures: suiteOf(1), members: r.members, quick: QUICK, timeoutMs: 5000 });
    for (const a of ["quick", "full", "solo"] as const) {
      const arm = res.fixtures[0].arms[a];
      expect(arm).toMatchObject({ findingsStatus: "ok", tp: 1, fp: 0, fn: 0, dropped: 1 });
      expect("cleanPass" in arm).toBe(false);
    }
  });

  it("treats one usable answer as single_member: no verdict, all labels missed, no clean pass", async () => {
    const r = roster((id, _c, dry) => id === "claude" ? undefined : { ...dry, async *ask() { throw new MemberError(id, "exit", "down"); } });
    const fixtures = [...suiteOf(1), ...parseReviewSuite(man([{ id: "clean-1", defects: [] }]), read).fixtures];
    const res = await runReviewEval({ fixtures, members: r.members, quick: QUICK, timeoutMs: 5000 });
    expect(res.fixtures[0].arms.quick).toMatchObject({ outcome: "single_member", verdict: false, tp: 0, fp: 0, fn: 1 });
    expect(res.fixtures[1].arms.quick).toMatchObject({ outcome: "single_member", cleanPass: false });
    expect(res.summary.quick.singleMember).toBe(2);
  });

  it("records a solo call that throws as failed", async () => {
    const r = roster((id, _c, dry) => id !== "claude" ? undefined : { ...dry, async *ask(p, s, o) { if (p.includes("After your review")) throw new MemberError(id, "exit", "x"); yield* dry.ask(p, s, o); } });
    const res = await runReviewEval({ fixtures: suiteOf(1), members: r.members, quick: QUICK, timeoutMs: 5000 });
    expect(res.fixtures[0].arms.solo).toMatchObject({ outcome: "failed", verdict: false, fn: 1, calls: 1 });
  });

  it("stops on cancel, keeping only finished fixtures and every call spent", async () => {
    const ctrl = new AbortController();
    const r = roster((id, _c, dry) => id !== "claude" ? undefined : { ...dry, async *ask(p, s, o) { if (r.state.msgs.at(-1)!.startsWith("[2/")) ctrl.abort(); yield* dry.ask(p, s, o); } });
    const res = await runReviewEval({ fixtures: suiteOf(2), members: r.members, quick: QUICK, timeoutMs: 5000, signal: ctrl.signal, onProgress: r.onProgress });
    expect(res.cancelled).toBe(true);
    expect(res.fixtures).toHaveLength(1);
    const f1 = Object.values(res.fixtures[0].arms).reduce((n, a) => n + a.calls, 0);
    expect(res.totalCalls).toBeGreaterThan(f1);
  });

  it("a deadline hit in quick is a no-verdict arm, not a cancelled eval", async () => {
    vi.useFakeTimers();
    const r = roster((id, cur, dry) => id !== "claude" ? undefined : {
      ...dry, async *ask(p, s, o) { if (cur() === "quick" && /chairman/i.test(p)) await hang(s, id); yield* dry.ask(p, s, o); },
    });
    const p = runReviewEval({ fixtures: suiteOf(1), members: r.members, quick: { deadlineSec: 120, chairReserveSec: 5 }, timeoutMs: 600000, now: () => Date.now(), onProgress: r.onProgress });
    await vi.advanceTimersByTimeAsync(125_000);
    const res = await p;
    expect(res.cancelled).toBeUndefined();
    expect(res.fixtures[0].arms.quick).toMatchObject({ deadlineHit: true, outcome: "no_verdict", fn: 1 });
  });
});

describe("unranked full arm", () => {
  it("is scored as a verdict, marked unranked, at ten calls", async () => {
    const finding = { path: "a.ts", line: 3, side: "new", severity: "major", title: "sentinel-accept-0 bug", evidence: "three", impact: "x" };
    const withFindings = (prose: string) => `${prose}\n\n\`\`\`json\n${JSON.stringify({ findings: [finding] })}\n\`\`\``;
    const r = roster((id) => mockMember({
      id,
      respond: (p) => p.includes("You are the chairman") ? withFindings("VERDICT") : p.includes('"ranking"') ? "not json" : p.includes("Cite only lines that appear in the diff.") ? withFindings("solo review") : `opening by ${id}`,
    }));
    const res = await runReviewEval({ fixtures: suiteOf(1), members: r.members, quick: QUICK, timeoutMs: 5000 });
    const arms = res.fixtures[0].arms;
    expect(arms.full).toMatchObject({ calls: 10, outcome: "verdict", rankingFallback: "no_valid_ballots", tp: 1, fp: 0, fn: 0 });
    expect(arms.quick.calls).toBe(4);
    expect(arms.solo.calls).toBe(1);
    expect(arms.quick.rankingFallback).toBeUndefined();
    const row = renderReviewEvalMarkdown(res).split("\n").find((l) => l.startsWith(`| ${res.fixtures[0].id} |`))!;
    expect(row.split(" | ")[4]).toBe("verdict (unranked)");
  });
});

describe("renderReviewEvalMarkdown", () => {
  it("renders one row per arm and per fixture for a 12-fixture dry run", async () => {
    const { suite } = bundled();
    const members = ["claude", "codex", "gemini"].map(dryRunMember);
    const res = await runReviewEval({ fixtures: suite.fixtures, members, quick: QUICK, timeoutMs: 5000 });
    const md = renderReviewEvalMarkdown(res, "low");
    for (const arm of ["quick", "full", "solo"]) expect(md.match(new RegExp(`^\\| ${arm} \\|`, "gm"))).toHaveLength(1);
    expect(md.match(/^\| r\d\d \|/gm)).toHaveLength(12);
    expect(md).toMatch(/paraphrase/);
    expect(md).toContain("n/a"); // no findings at all: precision has a zero denominator
    expect(md).not.toContain("Incomplete");
    expect(md).toMatch(/cwd and environment hints only/);
    expect(renderReviewEvalMarkdown({ ...res, cancelled: true })).toContain("Incomplete");
  });
});

describe("selectable arms and reviewers", () => {
  const block = (findings: unknown[]) => `\n\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\``;
  const hit = { path: "a.ts", line: 3, side: "new", severity: "major", title: "sentinel-accept-0 bug", evidence: "three", impact: "x" };
  /** Mock members for the given ids that record (id, prompt) and answer through `respond`. */
  function mocks(ids: string[], respond: (p: string, id: string) => string = () => "opening") {
    const prompts: Array<{ id: string; prompt: string }> = [];
    const members = ids.map((id) => mockMember({ id, respond: (p) => { prompts.push({ id, prompt: p }); return respond(p, id); } }));
    return { members, prompts };
  }
  const isChair = (p: string) => p.includes("You are the chairman");
  const isSolo = (p: string) => p.includes("Cite only lines that appear in the diff.") && !isChair(p);

  it("selected arms only, rotated", async () => {
    const r = roster();
    const fixtures = suiteOf(2);
    const res = await runReviewEval({ fixtures, members: r.members, arms: ["quick", "solo"], quick: QUICK, timeoutMs: 5000, onProgress: r.onProgress });
    expect(r.state.arms).toEqual(["quick", "solo", "solo", "quick"]);
    expect(r.state.prompts.some((p) => p.prompt.includes('"ranking"'))).toBe(false);
    expect(Object.keys(res.fixtures[0].arms).sort()).toEqual(["quick", "solo"]);
    expect(Object.keys(res.summary).sort()).toEqual(["quick", "solo"]);
    expect(res.plan).toEqual({ fixtures: fixtures.map((f) => f.id), arms: ["quick", "solo"], chair: "claude", solo: "claude" });
  });

  it("canonicalises the arm order whatever the caller lists", async () => {
    const r = roster();
    const res = await runReviewEval({ fixtures: suiteOf(1), members: r.members, arms: ["solo", "quick"], quick: QUICK, timeoutMs: 5000, onProgress: r.onProgress });
    expect(r.state.arms).toEqual(["quick", "solo"]);
    expect(res.plan!.arms).toEqual(["quick", "solo"]);
  });

  it("no claude roster: chair and solo default to the first member", async () => {
    const m = mocks(["codex", "gemini", "local-qwen"], (p) => (isChair(p) || isSolo(p) ? `VERDICT${block([])}` : "opening"));
    const res = await runReviewEval({ fixtures: suiteOf(1, false), members: m.members, arms: ["quick", "solo"], quick: QUICK, timeoutMs: 5000 });
    expect(res.plan).toMatchObject({ chair: "codex", solo: "codex" });
    expect(m.prompts.filter((p) => isChair(p.prompt)).map((p) => p.id)).toEqual(["codex"]);
    const solo = m.prompts.filter((p) => p.prompt.includes("After your review"));
    expect(solo.map((p) => p.id)).toEqual(["codex"]);
  });

  it("records the preferred chair in the plan and the actual chair on the arm", async () => {
    const m = mocks(["claude", "codex", "gemini"], (p) => (isChair(p) ? `VERDICT${block([])}` : "opening"));
    m.members[1] = { ...m.members[1], async *ask() { throw new MemberError("codex", "exit", "down"); } };
    const res = await runReviewEval({ fixtures: suiteOf(1), members: m.members, arms: ["quick"], chair: "codex", quick: QUICK, timeoutMs: 5000 });
    expect(res.plan!.chair).toBe("codex");
    expect(res.fixtures[0].arms.quick!.chairId).toBeTruthy();
    expect(res.fixtures[0].arms.quick!.chairId).not.toBe("codex");
  });

  it("records who received the chair call when every chair attempt fails", async () => {
    const m = mocks(["claude", "codex", "gemini"]);
    m.members = m.members.map((x) => ({ ...x, async *ask(p: string, sig: AbortSignal, o?: AskOptions) {
      if (x.id === "codex" || isChair(p)) throw new MemberError(x.id, "exit", "down");
      yield* x.ask(p, sig, o);
    } }));
    const res = await runReviewEval({ fixtures: suiteOf(1), members: m.members, arms: ["quick"], chair: "codex", quick: QUICK, timeoutMs: 5000 });
    const q = res.fixtures[0].arms.quick!;
    expect(q.chairId).toBeNull();
    expect(q.chairAttempts).toEqual(["claude"]);
    expect(renderReviewEvalMarkdown(res)).toContain("no chair; tried claude");
  });

  it("solo success goes through the production path", async () => {
    const m = mocks(["claude", "codex", "gemini"], (p) => (isSolo(p) ? `solo review${block([hit])}` : "opening"));
    const res = await runReviewEval({ fixtures: suiteOf(1), members: m.members, arms: ["solo"], quick: QUICK, timeoutMs: 5000 });
    expect(res.fixtures[0].arms.solo).toMatchObject({ outcome: "solo_review", verdict: true, findingsStatus: "ok", tp: 1, fp: 0, fn: 0, calls: 1 });
    expect(res.summary.solo).toMatchObject({ verdictRate: 1, singleMember: 0 });
    const clean = await runReviewEval({ fixtures: suiteOf(1, false), members: mocks(["claude"], () => `all good${block([])}`).members, arms: ["solo"], quick: QUICK, timeoutMs: 5000 });
    expect(clean.fixtures[0].arms.solo).toMatchObject({ outcome: "solo_review", cleanPass: true });
    expect(renderReviewEvalMarkdown(res)).toContain("solo_review");
  });

  it("a findings-only solo reply is failed", async () => {
    const m = mocks(["claude"], () => block([hit]).trim());
    const res = await runReviewEval({ fixtures: suiteOf(1), members: m.members, arms: ["solo"], quick: QUICK, timeoutMs: 5000 });
    expect(res.fixtures[0].arms.solo).toMatchObject({ outcome: "failed", verdict: false, tp: 0, fn: 1, calls: 1 });
  });

  it("never sends a label with only the solo arm selected", async () => {
    const r = roster();
    await runReviewEval({ fixtures: suiteOf(1), members: r.members, arms: ["solo"], quick: QUICK, timeoutMs: 5000, onProgress: r.onProgress });
    expect(r.state.prompts).toHaveLength(1);
    expect(r.state.prompts[0].prompt).not.toMatch(/sentinel|d-1|bug/i);
  });

  it("cancel counts only selected arms", async () => {
    const ctrl = new AbortController();
    const r = roster((id, _c, dry) => id !== "claude" ? undefined : { ...dry, async *ask(p, s, o) { if (r.state.msgs.at(-1)!.startsWith("[2/")) ctrl.abort(); yield* dry.ask(p, s, o); } });
    const res = await runReviewEval({ fixtures: suiteOf(2), members: r.members, arms: ["quick", "solo"], quick: QUICK, timeoutMs: 5000, signal: ctrl.signal, onProgress: r.onProgress });
    expect(res.cancelled).toBe(true);
    expect(res.fixtures).toHaveLength(1);
    expect(res.plan).toBeDefined();
    expect(res.totalCalls).toBeGreaterThan(Object.values(res.fixtures[0].arms).reduce((n, a) => n + a!.calls, 0));
  });

  it("throws when the chair or solo reviewer is not a member", async () => {
    const members = mocks(["claude", "codex", "local-qwen"]).members;
    await expect(runReviewEval({ fixtures: suiteOf(1), members, chair: "gemini", quick: QUICK, timeoutMs: 5000 })).rejects.toThrow(/chair/);
    await expect(runReviewEval({ fixtures: suiteOf(1), members, arms: ["solo"], solo: "gemini", quick: QUICK, timeoutMs: 5000 })).rejects.toThrow(/solo/);
  });
});

describe("phrase misses", () => {
  const D: ReviewDefect = { id: "d-1", description: "d", accept: ["bug"], anchors: [{ path: "a.ts", side: "new", line: 3, tolerance: 1 }] };
  const F = (over: Partial<Finding> = {}): Finding => ({ path: "a.ts", line: 4, side: "new", severity: "major", title: "wrong value", evidence: "x", impact: "breaks pagination", ...over });
  const tot = (s: { tp: number; fp: number; fn: number }) => ({ tp: s.tp, fp: s.fp, fn: s.fn });

  it("lists a same-location paraphrase without changing the score", () => {
    const s = scoreFindings([F()], [D], files);
    expect(tot(s)).toEqual({ tp: 0, fp: 1, fn: 1 });
    expect(s.phraseMisses).toEqual([{ finding: 0, defect: "d-1" }]);
    expect(scoreFindings([F({ side: "old" })], [D], files).phraseMisses).toEqual([]);
    const far = { ...D, anchors: [{ path: "a.ts", side: "new" as const, line: 7, tolerance: 2 }] };
    expect(scoreFindings([F({ line: 9 })], [far], files).phraseMisses).toEqual([]);
    const m = scoreFindings([F({ line: 3, title: "a bug here" }), F({ line: 3, title: "other wording" })], [D], files);
    expect(tot(m)).toEqual({ tp: 1, fp: 1, fn: 0 });
    expect(m.phraseMisses).toEqual([]);
  });

  it("reaches the result as rows with the accepted phrases", async () => {
    const paraphrase = { path: "a.ts", line: 3, side: "new", severity: "major", title: "wrong value", evidence: "three", impact: "x" };
    const members = ["claude", "codex", "gemini"].map((id) => mockMember({ id, respond: (p) => (p.includes("You are the chairman") ? `VERDICT\n\n\`\`\`json\n${JSON.stringify({ findings: [paraphrase] })}\n\`\`\`` : "opening") }));
    const fixtures = suiteOf(1);
    const res = await runReviewEval({ fixtures, members, arms: ["quick"], quick: QUICK, timeoutMs: 5000 });
    expect(res.phraseMisses).toEqual([expect.objectContaining({ fixture: fixtures[0].id, arm: "quick", defect: "sentinel-defect-0", accept: ["sentinel-accept-0"], title: "wrong value" })]);
    const arm = res.fixtures[0].arms.quick!;
    expect(arm).toMatchObject({ tp: 0, fp: 1, fn: 1 });
  });
});

describe("renderReviewEvalMarkdown plans", () => {
  const arm = (over: Record<string, unknown> = {}) => ({
    outcome: "verdict", verdict: true, findingsStatus: "ok", findings: [], dropped: 0, tp: 0, fp: 0, fn: 1, matches: [], phraseMisses: [], wallMs: 1000, calls: 3, ...over,
  });
  const sum = (calls = 3) => ({ precision: null, recall: 0, tp: 0, fp: 0, fn: 1, verdictRate: 1, cleanPassRate: null, parseFailures: 0, dropped: 0, medianWallMs: 1000, calls, failed: 0, singleMember: 0, noVerdict: 0 });
  const base = { members: ["claude", "codex"], budget: { deadlineSec: 120, chairReserveSec: 30 }, totalCalls: 3 };

  it("renders a legacy-shaped result", () => {
    const res = { ...base, fixtures: [{ id: "r01", labels: 1, arms: { quick: arm(), full: arm(), solo: arm() } }], summary: { quick: sum(), full: sum(), solo: sum() } };
    const md = renderReviewEvalMarkdown(res as never);
    for (const a of ["quick", "full", "solo"]) expect(md.match(new RegExp(`^\\| ${a} \\|`, "gm"))).toHaveLength(1);
    const row = md.split("\n").find((l) => l.startsWith("| r01 |"))!;
    expect(row.split(" | ")).toHaveLength(8);
    expect(md).toContain("Phrase misses: none.");
    expect(md).toContain("quick deadline 120s");
    expect(md).toContain("Failures: diagnostics unavailable");
    expect(md).not.toMatch(/Budgets:|wall cap/);
  });

  it("renders only the planned arms and the actual chair", () => {
    const res = {
      ...base, plan: { fixtures: ["r01"], arms: ["quick", "solo"], chair: "codex", solo: "codex" },
      fixtures: [{ id: "r01", labels: 1, arms: { quick: arm({ chairId: "gemini" }), solo: arm({ outcome: "solo_review" }) } }],
      summary: { quick: sum(), solo: sum() },
    };
    const md = renderReviewEvalMarkdown(res as never);
    expect(md.match(/^\| (quick|full|solo) \|/gm)).toHaveLength(2);
    expect(md.split("\n").find((l) => l.startsWith("| fixture |"))).not.toContain("full");
    expect(md).toContain("verdict (chair gemini)");
    const same = renderReviewEvalMarkdown({ ...res, fixtures: [{ id: "r01", labels: 1, arms: { quick: arm({ chairId: "codex" }), solo: arm() } }] } as never);
    expect(same).toContain("| verdict |");
    expect(same).not.toContain("(chair");
  });

  it("renders a phrase-miss row", () => {
    const res = {
      ...base, fixtures: [], summary: { quick: sum(), full: sum(), solo: sum() },
      phraseMisses: [{ fixture: "r01", arm: "quick", path: "a.ts", side: "new", line: 4, title: "t", impact: "i", defect: "d-1", accept: ["bug", "oops"] }],
    };
    const md = renderReviewEvalMarkdown(res as never);
    expect(md).toContain("a.ts:new:4");
    expect(md).toContain("d-1");
    expect(md).toContain("bug; oops");
  });

  it("escapes pipes and line breaks in phrase-miss cells", () => {
    const pm = { fixture: "r01", arm: "quick", path: "a|b.ts", side: "new", line: 4, title: "a | b\nc", impact: "x\r\ny", defect: "d-1", accept: ["p|q"] };
    const md = renderReviewEvalMarkdown({ ...base, fixtures: [], summary: { quick: sum(), full: sum(), solo: sum() }, phraseMisses: [pm] } as never);
    const row = md.split("\n").find((l) => l.startsWith("| quick | r01 |"))!;
    expect(row).toContain("a\\|b.ts:new:4 | a \\| b c | x y | d-1 | p\\|q |");
  });

  it("summarizes a solo-only result without an arm list", () => {
    const fixtures = [{ id: "r01", labels: 1, arms: { solo: arm({ outcome: "solo_review" }) } }];
    expect(Object.keys(summarizeReviewEval(fixtures as never))).toEqual(["solo"]);
  });
});

describe("review-eval wall caps and budgets", () => {
  it("formats the default budget line", () => {
    const o = { quick: { deadlineSec: 120, chairReserveSec: 30 }, timeoutMs: 1_200_000 };
    const all = reviewEvalBudgets(["quick", "full", "solo"], o);
    expect(formatReviewBudgets(all)).toBe(
      "Budgets per fixture — quick 120s wall, 90s answer cutoff, 30s chair reserve. Full 600s wall. Solo 300s wall. Per call after dispatch — 300s first-output grace, 90s stream idle, 1200s ceiling. The earliest applicable timer wins.",
    );
    const solo = reviewEvalBudgets(["solo"], o);
    expect(Object.keys(solo).sort()).toEqual(["perCall", "solo"]);
    const line = formatReviewBudgets(solo);
    expect(line).toContain("Solo 300s wall");
    expect(line).not.toMatch(/quick|Full/);
  });

  /** A member that streams a chunk every 10 s until aborted, but only for the fixture's patch; otherwise a dry answer. */
  const streamer = (id: string, patchMarker: string): CouncilMember => {
    const dry = dryRunMember(id);
    return {
      ...dry,
      async *ask(p, s, o) {
        if (!p.includes(patchMarker)) { yield* dry.ask(p, s, o); return; }
        for (;;) {
          await new Promise<void>((r) => { const t = setTimeout(r, 10_000); s.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
          if (s.aborted) throw new MemberError(id, "cancelled", "aborted");
          yield "still working ";
        }
      },
    };
  };
  const bundledFixtures = (...ids: string[]) => { const { suite } = bundled(); return ids.map((id) => suite.fixtures.find((f) => f.id === id)!); };

  it("a streaming solo that reaches its cap makes one call and the plan continues", async () => {
    vi.useFakeTimers();
    const fixtures = bundledFixtures("r05", "r01");
    const marker = fixtures[0].patch.split("\n")[0];
    expect(fixtures[1].patch).not.toContain(marker);
    const res = runReviewEval({ fixtures, members: [streamer("claude", marker)], arms: ["solo"], quick: QUICK, timeoutMs: 1_200_000, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(300_000);
    const out = await res;
    expect(out.cancelled).toBeUndefined();
    expect(out.fixtures).toHaveLength(2);
    expect(out.fixtures[0].arms.solo).toMatchObject({ calls: 1, wallCapHit: true, outcome: "failed" });
    expect(out.fixtures[1].arms.solo).toMatchObject({ calls: 1, outcome: "solo_review" });
    expect(out.budgets!.solo!.wallSec).toBe(300);
  });

  it("full expiring during ranking makes no later dispatch", async () => {
    vi.useFakeTimers();
    const dispatched: string[] = [];
    const rank = (p: string) => p.includes('"ranking"');
    const ms = ["claude", "codex", "gemini"].map((id) => {
      const dry = dryRunMember(id);
      const m: CouncilMember = {
        ...dry, concurrencyGroup: id === "claude" ? undefined : "g",
        async *ask(p, s, o) {
          dispatched.push(`${id}:${rank(p) ? "rank" : /chairman/i.test(p) ? "chair" : "answer"}`);
          if (rank(p) && id !== "gemini") { await hang(s, id); return; }
          yield* dry.ask(p, s, o);
        },
      };
      return m;
    });
    // claude's rank call hangs; codex (group g) hangs too, so gemini (group g) is queued behind it.
    const res = runReviewEval({ fixtures: suiteOf(1), members: ms, arms: ["full"], wallCaps: { fullSec: 60 }, quick: QUICK, timeoutMs: 1_200_000, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(65_000);
    const out = await res;
    expect(dispatched.filter((d) => d.endsWith(":chair"))).toEqual([]);
    expect(dispatched.filter((d) => d === "gemini:rank")).toEqual([]);
    const full = out.fixtures[0].arms.full;
    expect(full.calls).toBe(dispatched.length);
    expect(full).toMatchObject({ wallCapHit: true, outcome: "no_verdict" });
  });

  it("full expiring during ranking makes no rank retry", async () => {
    vi.useFakeTimers();
    const dispatched: string[] = [];
    const rank = (p: string) => p.includes('"ranking"');
    const ms = ["claude", "codex", "gemini"].map((id) => {
      const dry = dryRunMember(id);
      const m: CouncilMember = {
        ...dry,
        async *ask(p, s, o) {
          dispatched.push(`${id}:${rank(p) ? "rank" : /chairman/i.test(p) ? "chair" : "answer"}`);
          // Ignores the abort: once the cap fires it returns unparseable text, which would normally trigger a repair retry.
          if (rank(p)) { await new Promise<void>((r) => s.addEventListener("abort", () => r(), { once: true })); yield "not json"; return; }
          yield* dry.ask(p, s, o);
        },
      };
      return m;
    });
    const res = runReviewEval({ fixtures: suiteOf(1), members: ms, arms: ["full"], wallCaps: { fullSec: 60 }, quick: QUICK, timeoutMs: 1_200_000, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(65_000);
    const out = await res;
    for (const id of ms.map((m) => m.id)) expect(dispatched.filter((d) => d === `${id}:rank`).length).toBeLessThanOrEqual(1);
    expect(dispatched.filter((d) => d.endsWith(":chair"))).toEqual([]);
    const full = out.fixtures[0].arms.full;
    expect(full.calls).toBe(dispatched.length);
    expect(full).toMatchObject({ wallCapHit: true, outcome: "no_verdict" });
  });

  it("full expiring during chair synthesis makes no fallback dispatch", async () => {
    vi.useFakeTimers();
    const chairCalls: string[] = [];
    const r = roster((id, _c, dry) => ({
      ...dry,
      async *ask(p, s, o) {
        if (/chairman/i.test(p)) { chairCalls.push(id); await hang(s, id); return; }
        yield* dry.ask(p, s, o);
      },
    }));
    const res = runReviewEval({ fixtures: suiteOf(1), members: r.members, arms: ["full"], wallCaps: { fullSec: 60 }, quick: QUICK, timeoutMs: 1_200_000, now: () => Date.now(), onProgress: r.onProgress });
    await vi.advanceTimersByTimeAsync(65_000);
    const out = await res;
    expect(chairCalls).toHaveLength(1);
    expect(out.fixtures[0].arms.full).toMatchObject({ wallCapHit: true, outcome: "no_verdict" });
  });
});

describe("review-eval failure rows", () => {
  type Err = { stage: "answer" | "rank" | "debate" | "chairman"; memberId: string; kind: MemberError["kind"]; message: string; raw?: string; elapsedMs?: number; timeoutReason?: MemberError["timeoutReason"] };
  const tr = (over: Record<string, unknown> = {}) => ({ errors: [] as Err[], answers: {}, chairmanId: "claude", usage: [], ...over }) as never;
  const ok = { outcome: "verdict" as const, findingsStatus: "ok" as const };
  const row = (e: Err, extra: Record<string, unknown> = {}, ctx: Record<string, unknown> = {}) => armFailures(tr({ errors: [e], ...extra }), "full", { ...ok, ...ctx });
  const err = (over: Partial<Err> = {}): Err => ({ stage: "answer", memberId: "codex", kind: "timeout", message: "timed out", ...over });

  it("maps member errors to failure rows", () => {
    for (const reason of ["no-output", "idle", "ceiling"] as const) {
      expect(row(err({ elapsedMs: 300000, timeoutReason: reason }))).toEqual([
        { memberId: "codex", stage: "answer", kind: "timeout", timeoutReason: reason, elapsedMs: 300000, message: { "no-output": "no output within grace", idle: "stream idle", ceiling: "hit ceiling" }[reason] },
      ]);
    }
    // active cutoff keeps the engine's reason; a queued one is cancelled with elapsed 0 and identified by cutoffMembers
    expect(row(err({ timeoutReason: "cutoff", elapsedMs: 90000 }))[0]).toMatchObject({ kind: "timeout", timeoutReason: "cutoff" });
    expect(row(err({ kind: "cancelled", message: "cancelled", elapsedMs: 0 }), { cutoffMembers: ["codex"] }, { capHit: "quick-deadline" })[0])
      .toMatchObject({ kind: "cancelled", timeoutReason: "cutoff", elapsedMs: 0 });
    // quick deadline: cancelled chair row takes the cap's reason, earlier exit row keeps its own, plus an arm row
    const q = armFailures(
      tr({ errors: [err({ kind: "exit", message: "boom", elapsedMs: 5 }), err({ stage: "chairman", memberId: "claude", kind: "cancelled", message: "cancelled", elapsedMs: 100 })] }),
      "quick", { outcome: "no_verdict", findingsStatus: "none", capHit: "quick-deadline", capElapsedMs: 120000, capSec: 120 },
    );
    expect(q.map((r) => [r.stage, r.kind, r.timeoutReason])).toEqual([["answer", "exit", null], ["chairman", "cancelled", "quick-deadline"], ["arm", "timeout", "quick-deadline"]]);
    expect(q[2]).toMatchObject({ memberId: null, elapsedMs: 120000, message: "quick deadline 120s reached" });
    expect(row(err({ kind: "exit", message: "provider down", elapsedMs: 1500 }))[0]).toMatchObject({ kind: "exit", timeoutReason: null, elapsedMs: 1500 });
    // findings-only chair reply: no own elapsed, usage supplies it even when ok
    expect(row(err({ stage: "chairman", memberId: "claude", kind: "empty" }), { usage: [{ stage: "chairman", memberId: "claude", ok: true, elapsedMs: 4200 }] })[0].elapsedMs).toBe(4200);
    expect(row(err({ kind: "exit" }))[0].elapsedMs).toBeNull();
    expect(row(err({ kind: "exit", elapsedMs: 0 }))[0].elapsedMs).toBe(0);
  });

  it("maps findings, fallback and arm-level rows", () => {
    const bad = armFailures(tr({ chairmanId: "codex" }), "full", { outcome: "verdict", findingsStatus: "parse_error", parseError: "no block" });
    expect(bad).toEqual([{ memberId: "codex", stage: "chairman", kind: "findings_parse", timeoutReason: null, elapsedMs: null, message: "no block" }]);
    const fb = row(err({ stage: "chairman", memberId: "claude", kind: "exit", message: "boom", elapsedMs: 10 }), { chairmanId: "codex" });
    expect(fb).toHaveLength(1);
    const none = armFailures(tr({ error: "every chairman attempt failed" }), "full", { outcome: "failed", findingsStatus: "none" });
    expect(none).toEqual([{ memberId: null, stage: "arm", kind: "no_review", timeoutReason: null, elapsedMs: null, message: "no review (failed)" }]);
  });

  it("never reads raw", () => {
    const [r] = row(err({ kind: "exit", message: `first\nsecond ${"x".repeat(500)}`, raw: "SECRET-RAW" }));
    expect(r.message).toBe("provider error");
    expect(JSON.stringify(r)).not.toContain("SECRET-RAW");
  });

  it("writes member and arm diagnostics to JSON and Markdown", async () => {
    vi.useFakeTimers();
    const fixtures = [bundled().suite.fixtures.find((f) => f.id === "r05")!];
    const dry = dryRunMember("claude");
    const m: CouncilMember = { ...dry, async *ask(_p, s) { for (;;) { await new Promise<void>((r) => { const t = setTimeout(r, 10_000); s.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); }); if (s.aborted) throw new MemberError("claude", "cancelled", "aborted"); yield "x "; } } };
    const p = runReviewEval({ fixtures, members: [m], arms: ["solo"], quick: QUICK, timeoutMs: 1_200_000, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(300_000);
    const res = await p;
    const arm = JSON.parse(JSON.stringify(res)).fixtures[0].arms.solo;
    expect(arm.failures).toMatchObject([
      { memberId: "claude", stage: "answer", kind: "cancelled", timeoutReason: "wall-cap" },
      { memberId: null, stage: "arm", kind: "timeout", timeoutReason: "wall-cap", elapsedMs: 300000 },
    ]);
    const md = renderReviewEvalMarkdown(res);
    expect(md).toContain("## Failures");
    expect(md).toContain("| r05 | solo | claude | answer | cancelled | wall-cap |");
    expect(md).toContain("| r05 | solo | n/a | arm | timeout | wall-cap | 300.0s | solo wall cap 300s reached |");
    expect(md).toContain("Budgets: Budgets per fixture — Solo 300s wall.");
  });

  it("a user stop during cap cleanup stays a cancel with every call counted", async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    const fixtures = [bundled().suite.fixtures.find((f) => f.id === "r05")!];
    const dry = dryRunMember("claude");
    const m: CouncilMember = {
      ...dry,
      async *ask(_p, s) {
        await new Promise<void>((r) => s.addEventListener("abort", () => r(), { once: true }));
        await sleep(5000); // slow adapter cleanup after the cap's abort
        throw new MemberError("claude", "cancelled", "aborted");
      },
    };
    const p = runReviewEval({ fixtures, members: [m], arms: ["solo"], quick: QUICK, timeoutMs: 1_200_000, signal: ctrl.signal, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(302_000);
    ctrl.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await p;
    expect(res.cancelled).toBe(true);
    expect(res.fixtures).toHaveLength(0);
    expect(res.totalCalls).toBe(1);
  });

  it("never copies provider text into a failure message", async () => {
    // e.g. claude's envelopeAnswer appends the last 500 chars of stdout to an exit message
    const leak = "PROVIDER-STDOUT-TAIL";
    const rows = armFailures(tr({ error: `exit 1: ${leak}`, errors: [
      err({ kind: "exit", message: `exit 1: ${leak}` }), err({ memberId: "gemini", kind: "exit", message: `claude error: ${leak}` }),
      err({ memberId: "a", kind: "invalid", message: leak }), err({ memberId: "b", kind: "parse", message: leak }), err({ memberId: "c", kind: "empty", message: leak }),
      err({ memberId: "d", timeoutReason: "no-output", message: leak }), err({ memberId: "e", timeoutReason: "idle", message: leak }),
      err({ memberId: "f", timeoutReason: "ceiling", message: leak }), err({ memberId: "g", kind: "cancelled", message: leak }),
    ] }), "full", { outcome: "failed", findingsStatus: "none" });
    expect(rows.map((r) => r.message)).toEqual([
      "exited with code 1", "provider error", "invalid ranking", "unparseable output", "produced no output",
      "no output within grace", "stream idle", "hit ceiling", "cancelled",
    ]);
    const none = armFailures(tr({ error: `exit 1: ${leak}` }), "solo", { outcome: "failed", findingsStatus: "none" });
    expect(none[0]).toMatchObject({ kind: "no_review", message: "no review (failed)" });
    // end to end: the provider's message reaches neither the saved JSON nor the Markdown
    const fixtures = [bundled().suite.fixtures.find((f) => f.id === "r05")!];
    const m: CouncilMember = { ...dryRunMember("claude"), async *ask() { throw new MemberError("claude", "exit", `exit 1: ${leak}`, "RAW"); } };
    const res = await runReviewEval({ fixtures, members: [m], arms: ["solo"], quick: QUICK, timeoutMs: 5000 });
    expect(res.fixtures[0].arms.solo!.failures![0]).toMatchObject({ memberId: "claude", kind: "exit", message: "exited with code 1" });
    expect(JSON.stringify(res)).not.toContain(leak);
    expect(renderReviewEvalMarkdown(res)).not.toContain(leak);
  });

  it("keeps a member's own timeout when the wall cap fires during its cleanup", async () => {
    vi.useFakeTimers();
    const fixtures = [bundled().suite.fixtures.find((f) => f.id === "r05")!];
    const m: CouncilMember = {
      ...dryRunMember("claude"),
      async *ask(_p, s) {
        await new Promise<void>((r) => s.addEventListener("abort", () => r(), { once: true }));
        await sleep(10_000); // slow cleanup after its own 300 s first-output timeout; the 301 s cap fires meanwhile
        throw new MemberError("claude", "cancelled", "aborted");
      },
    };
    const p = runReviewEval({ fixtures, members: [m], arms: ["solo"], wallCaps: { soloSec: 301 }, quick: QUICK, timeoutMs: 1_200_000, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(320_000);
    const arm = (await p).fixtures[0].arms.solo!;
    expect(arm.wallCapHit).toBe(true);
    expect(arm.failures).toMatchObject([
      { memberId: "claude", stage: "answer", kind: "timeout", timeoutReason: "no-output" },
      { memberId: null, stage: "arm", kind: "timeout", timeoutReason: "wall-cap", elapsedMs: 301_000 },
    ]);
  });

  it("renders failure messages as literal Markdown", () => {
    const msg = "a\\|b [x](http://e) <img src=x> *y*";
    const res = { fixtures: [{ id: "r01", labels: 1, arms: { solo: { outcome: "failed", verdict: false, findingsStatus: "none", findings: [], dropped: 0, tp: 0, fp: 0, fn: 1, matches: [], phraseMisses: [], wallMs: 1, calls: 1,
      failures: [{ memberId: "claude", stage: "answer", kind: "exit", timeoutReason: null, elapsedMs: 5, message: msg }] } } }],
      plan: { fixtures: ["r01"], arms: ["solo"], solo: "claude" }, summary: {}, totalCalls: 1, members: ["claude"], budget: { deadlineSec: 120, chairReserveSec: 30 } };
    const md = renderReviewEvalMarkdown({ ...res, summary: summarizeReviewEval(res.fixtures as never) } as never);
    const row = md.split("\n").find((l) => l.startsWith("| r01 | solo | claude |"))!;
    expect(row.endsWith("| a\\\\\\|b \\[x\\](http://e) &lt;img src=x&gt; \\*y\\* |")).toBe(true);
    expect(row.split(/(?<!\\)\|/)).toHaveLength(10);
  });

  it("fills findings_parse elapsed from usage", () => {
    const usage = [{ stage: "answer", memberId: "local-qwen", ok: true, elapsedMs: 7000 }, { stage: "chairman", memberId: "codex", ok: true, elapsedMs: 4200 }];
    expect(armFailures(tr({ chairmanId: "codex", usage }), "full", { outcome: "verdict", findingsStatus: "parse_error", parseError: "no block" })[0].elapsedMs).toBe(4200);
    expect(armFailures(tr({ soloReview: { memberId: "local-qwen" }, usage }), "solo", { outcome: "solo_review", findingsStatus: "parse_error" })[0].elapsedMs).toBe(7000);
    expect(armFailures(tr({ chairmanId: "claude", usage }), "full", { outcome: "verdict", findingsStatus: "parse_error" })[0].elapsedMs).toBeNull();
  });

  const x = (over: Record<string, unknown> = {}) => ({ outcome: "verdict", verdict: true, findingsStatus: "ok", dropped: 0, failures: [], ...over });
  const fx = (arms: Record<string, unknown>) => ({ fixtures: [{ id: "r01", labels: 1, arms }], plan: { fixtures: ["r01"], arms: Object.keys(arms) } }) as never;
  it("strictBreaches", () => {
    expect(strictBreaches(fx({ quick: x(), full: x(), solo: x({ outcome: "solo_review" }) }))).toEqual([]);
    const five = strictBreaches(fx({
      a: x({ outcome: "single_member" }), b: x({ outcome: "no_verdict" }), c: x({ outcome: "failed" }), d: x({ findingsStatus: "parse_error" }), e: x({ wallCapHit: true }),
    }));
    expect(five).toHaveLength(5);
    expect(five[0]).toBe("r01 a (single_member)");
    expect(strictBreaches(fx({ full: x({ dropped: 2, failures: [{ kind: "exit" }] }) }))).toEqual([]);
  });
});
