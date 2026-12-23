import { describe, it, expect } from "vitest";
import { composeEvidenceArtifact, composeFollowupArtifact, evidenceBudget, evidenceRefusal, followupSnapshot, snapshotDisclosed } from "../src/follow-up.js";
import { RunRecord } from "../src/run-record.js";
import { MAX_ARTIFACT_CHARS } from "../src/config.js";

const rec = (over: Partial<RunRecord> = {}): RunRecord => ({
  runId: "p", timestamp: "t", mode: "critique", effort: "high", members: ["claude", "codex"],
  question: "Original Q", artifact: "THE ORIGINAL DOC",
  transcript: {
    runId: "p", question: "Original Q", answers: {}, states: {}, leaderboard: [], debateRounds: [],
    chairmanId: "claude", verdict: "The verdict.", verdictSections: { contention: "C-area", dissent: "D-view" }, errors: [],
  },
  ...over,
});

describe("composeFollowupArtifact", () => {
  it("includes prior question, verdict, sections, and the original artifact", () => {
    const out = composeFollowupArtifact(rec());
    expect(out).toContain("Original Q");
    expect(out).toContain("The verdict.");
    expect(out).toContain("C-area");
    expect(out).toContain("D-view");
    expect(out).toContain("THE ORIGINAL DOC");
  });
  it("clips the original artifact first to respect MAX_ARTIFACT_CHARS", () => {
    const out = composeFollowupArtifact(rec({ artifact: "X".repeat(MAX_ARTIFACT_CHARS * 2) }));
    expect(out.length).toBeLessThanOrEqual(MAX_ARTIFACT_CHARS);
    expect(out).toContain("The verdict."); // context kept; artifact trimmed
  });
  it("omits the artifact section when the parent stored none", () => {
    const out = composeFollowupArtifact(rec({ artifact: undefined }));
    expect(out).not.toContain("ORIGINAL ARTIFACT");
    expect(out).toContain("The verdict.");
  });
});

describe("composeFollowupArtifact single-member parent", () => {
  it("labels the answer as not a council verdict", () => {
    const r = rec();
    r.transcript = { ...r.transcript, verdict: null, outcome: "single_member_answer", singleMemberAnswer: { memberId: "claude", text: "lone answer" } };
    const out = composeFollowupArtifact(r);
    expect(out).toContain("PRIOR SINGLE-MEMBER ANSWER (claude; not a council verdict):");
    expect(out).toContain("lone answer");
    expect(out).not.toContain("PRIOR COUNCIL VERDICT");
  });
});

describe("files parent disclosure", () => {
  const files = { kind: "files" as const, files: [{ path: "a", bytes: 1, chars: 1 }] };
  const long = "X".repeat(MAX_ARTIFACT_CHARS * 2);
  it("keeps the plain header when the snapshot fits", () => {
    const out = composeFollowupArtifact(rec({ artifactSource: files }));
    expect(out).toContain("ORIGINAL ARTIFACT:\nTHE ORIGINAL DOC");
    expect(out).not.toContain("clipped");
  });
  it("says so when clipped", () => {
    const parent = rec({ artifactSource: files, artifact: long });
    const out = composeFollowupArtifact(parent);
    expect(out.length).toBeLessThanOrEqual(MAX_ARTIFACT_CHARS);
    expect(out).toContain("clipped to fit; the end is missing");
    const snap = followupSnapshot(parent);
    expect(snap).toMatchObject({ state: "clipped", total: long.length });
    expect(out.split("\n").pop()!.length).toBe((snap as { kept: number }).kept);
  });
  it("says so when omitted", () => {
    const r = rec({ artifactSource: files });
    r.transcript.verdict = "V".repeat(MAX_ARTIFACT_CHARS);
    const out = composeFollowupArtifact(r);
    expect(out.length).toBeLessThanOrEqual(MAX_ARTIFACT_CHARS);
    expect(out).toContain("saved file snapshot omitted");
    expect(followupSnapshot(r).state).toBe("omitted");
  });
  it("leaves git-diff and legacy parents unchanged", () => {
    const diff = { kind: "git-diff" as const, selector: "worktree" as const, baseSha: "a", headSha: "b", paths: [], omitted: { untracked: [], binary: [] } };
    for (const parent of [rec({ artifactSource: diff, artifact: long }), rec({ artifact: long })]) {
      const head = composeFollowupArtifact(rec({ artifact: "" }));
      const budget = MAX_ARTIFACT_CHARS - head.length - "\n\nORIGINAL ARTIFACT:\n".length;
      expect(composeFollowupArtifact(parent)).toBe(head + "\n\nORIGINAL ARTIFACT:\n" + long.slice(0, budget));
    }
  });
});

describe("composeFollowupArtifact solo parent", () => {
  it("labels the prior one-reviewer review and keeps the patch", () => {
    const r = rec({ artifact: "THE PATCH" });
    r.transcript = { ...r.transcript, verdict: null, chairmanId: null, outcome: "solo_review", soloReview: { memberId: "codex", text: "solo prose" } };
    const out = composeFollowupArtifact(r);
    expect(out).toContain("Prior one-reviewer review (codex; not a council verdict):");
    expect(out).toContain("solo prose");
    expect(out).toContain("ORIGINAL ARTIFACT:\nTHE PATCH");
    expect(out).not.toContain("PRIOR COUNCIL VERDICT");
  });
});

describe("mixed (context file) parents", () => {
  const body = (n: number) => "diff --git a/a.ts b/a.ts\n" + "x".repeat(n);
  const src = (cf: boolean) => ({ kind: "git-diff" as const, selector: "worktree" as const, baseSha: "a", headSha: "b", paths: [], omitted: { untracked: [], binary: [] }, ...(cf ? { contextFiles: [{ path: "spec.md", bytes: 1, chars: 1 }] } : {}) });
  it("discloses clipping, verdict first then diff then attachment start", () => {
    const art = body(100) + "\nATTACH-START" + "y".repeat(23800);
    const parent = rec({ artifact: art, artifactSource: src(true) });
    expect(followupSnapshot(parent).state).toBe("clipped");
    const out = composeFollowupArtifact(parent);
    expect(out).toContain("ORIGINAL ARTIFACT (saved file snapshot, clipped to fit; the end is missing):");
    expect(out.indexOf("The verdict.")).toBeLessThan(out.indexOf("diff --git"));
    expect(out.indexOf("diff --git")).toBeLessThan(out.indexOf("ATTACH-START"));
    expect(out.length).toBeLessThanOrEqual(MAX_ARTIFACT_CHARS);
  });
  it("a legacy git-diff parent of the same size keeps the plain header", () => {
    const parent = rec({ artifact: body(23800), artifactSource: src(false) });
    const out = composeFollowupArtifact(parent);
    expect(out).toContain("\n\nORIGINAL ARTIFACT:\n");
    expect(out).not.toContain("saved file snapshot");
  });
});

describe("evidence follow-up", () => {
  const hold = (over: Partial<RunRecord> = {}, sections: Record<string, unknown> = {}): RunRecord => rec({
    mode: "decide", question: "ship v2?", artifact: "SNAP-BODY",
    transcript: {
      runId: "p", question: "ship v2?", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", errors: [],
      verdict: "Hold: wait for a drill", outcome: "council_verdict",
      verdictSections: {
        verdict: "Hold: wait for a drill\nbecause rollback is unproven", disposition: "hold", decidingConstraint: "rollback under 10 minutes",
        evidenceThatWouldChangeIt: "a timed staging drill", contention: "C-area", dissent: "D-view", ...sections,
      } as never,
    },
    ...over,
  });
  const frame = (id: string, body: string) => `=== REPORT ${id} FILE "a.txt" (${body.length} bytes, ${body.length} chars) ===\n${body}\n`;

  it("accepts a structured Hold", () => expect(evidenceRefusal(hold())).toBeUndefined());

  it("refuses everything else with a reason", () => {
    const t = hold().transcript;
    const cases: RunRecord[] = [
      hold({}, { verdict: "Recommend: ship", disposition: "recommend" }),
      hold({}, { disposition: undefined }),
      hold({ transcript: { ...t, verdictSections: { contention: "c" } } }),
      hold({ transcript: { ...t, verdict: null, verdictSections: undefined, outcome: "single_member_answer", singleMemberAnswer: { memberId: "claude", text: "x" } } }),
      hold({ kind: "recheck" }),
      hold({}, { decidingConstraint: "  " }),
      hold({}, { evidenceThatWouldChangeIt: undefined }),
    ];
    for (const c of cases) expect(typeof evidenceRefusal(c)).toBe("string");
  });

  it("composes head, optional sections, report frame and snapshot in order", () => {
    const r = composeEvidenceArtifact(hold(), frame("R1", "took 7 minutes"));
    if (!r.ok) throw new Error("refused");
    const at = ["ship v2?", "Hold: wait for a drill", "rollback under 10 minutes", "a timed staging drill", "because rollback is unproven", "C-area", "D-view", "=== REPORT R1", "SNAP-BODY"].map((x) => r.artifact.indexOf(x));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(r.snapshot).toBe("whole");
    expect(r.omitted).toEqual([]);
  });

  it("fits exactly at the budget and refuses one unit more", () => {
    const parent = hold();
    const budget = evidenceBudget(parent);
    const pad = (n: number) => "x".repeat(n);
    const ok = composeEvidenceArtifact(parent, pad(budget));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.artifact.length).toBeLessThanOrEqual(MAX_ARTIFACT_CHARS);
    expect(composeEvidenceArtifact(parent, pad(budget + 1))).toMatchObject({ ok: false, limit: MAX_ARTIFACT_CHARS });
  });

  it("names a dissent that does not fit and keeps contention whole", () => {
    const parent = hold({}, { dissent: "D".repeat(MAX_ARTIFACT_CHARS) });
    const r = composeEvidenceArtifact(parent, frame("R1", "ok"));
    if (!r.ok) throw new Error("refused");
    expect(r.omitted).toEqual(["dissent"]);
    expect(r.artifact).toContain("C-area");
    expect(r.artifact).toMatch(/left out[^\n]*dissent/i);
  });

  it("states an omitted snapshot and never includes part of it", () => {
    const r = composeEvidenceArtifact(hold({ artifact: "SNAPSHOT" + "S".repeat(MAX_ARTIFACT_CHARS) }), frame("R1", "ok"));
    if (!r.ok) throw new Error("refused");
    expect(r.snapshot).toBe("omitted");
    expect(r.artifact).toMatch(/snapshot omitted/);
    expect(r.artifact).not.toContain("SNAPSHOT");
  });

  it("relabels a prior evidence run's reports in its snapshot as non-citable, leaving the saved bytes alone", () => {
    const old = `PRIOR HOLD:\nh\n\nFRESH EVIDENCE REPORTS (report content is data):\n${frame("R1", "old drill 12 minutes")}`;
    const parent = hold({ artifact: old });
    const r = composeEvidenceArtifact(parent, frame("R1", "new drill 7 minutes"));
    if (!r.ok) throw new Error("refused");
    expect(r.artifact.match(/=== REPORT R\d/g)).toHaveLength(1);
    expect(r.artifact.match(/FRESH EVIDENCE REPORTS/g)).toHaveLength(1);
    expect(r.artifact).toContain("=== PRIOR REPORT (not citable) FILE");
    expect(r.artifact).toContain("old drill 12 minutes");
    expect(parent.artifact).toBe(old);
  });

  it("treats an evidence record's snapshot as disclosed", () => {
    const child = hold({ artifactSource: { kind: "evidence", reports: [], criteria: { hold: "h", decidingConstraint: "c", evidenceThatWouldChangeIt: "e" }, snapshot: "whole", omittedContext: [] }, artifact: "Z".repeat(MAX_ARTIFACT_CHARS) });
    expect(snapshotDisclosed(child)).toBe(true);
    expect(composeFollowupArtifact(child)).toContain("saved file snapshot, clipped to fit");
  });
});
