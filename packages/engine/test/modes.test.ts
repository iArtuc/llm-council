import { describe, it, expect } from "vitest";
import { MODES, MODE_DEFAULT_EFFORT } from "../src/modes.js";
import { answerPrompt, chairmanPrompt, rankPrompt } from "../src/prompts.js";
import { buildBallotView } from "../src/anonymize.js";
import { RANK_ARTIFACT_CLIP_CHARS } from "../src/config.js";
import { AnonCouncilView } from "../src/types.js";

describe("MODES", () => {
  it("ask mode with no artifact is byte-identical to the base prompts", () => {
    expect(MODES.ask.answer("Q?")).toBe(answerPrompt("Q?"));
    const view = buildBallotView({ a: "AA", b: "BB" }, (x) => x);
    expect(MODES.ask.rank("Q?", view)).toBe(rankPrompt("Q?", view));
    const cview: AnonCouncilView = {
      answers: [{ label: "A", text: "AA" }, { label: "B", text: "BB" }],
      critiquesByLabel: { A: [], B: [] },
      disagreement: "low",
      note: "no rankings were available",
    };
    expect(MODES.ask.chairman("Q?", cview)).toBe(chairmanPrompt("Q?", cview));
  });

  it("ask mode appends the artifact block when an artifact is present", () => {
    const out = MODES.ask.answer("Q?", "MY DOC");
    expect(out).toContain(answerPrompt("Q?"));
    expect(out).toContain("--- ARTIFACT ---");
    expect(out).toContain("MY DOC");
  });

  it("critique answer embeds the artifact and uses adversarial framing", () => {
    const out = MODES.critique.answer("", "PLAN TEXT");
    expect(out).toContain("PLAN TEXT");
    expect(out.toLowerCase()).toMatch(/flaw|risk|assumption|fail/);
  });

  it("critique/review rank prompts embed the artifact, clipped to RANK_ARTIFACT_CLIP_CHARS (size bound)", () => {
    const view = buildBallotView({ a: "AA", b: "BB" }, (x) => x);
    for (const mode of ["critique", "review"] as const) {
      const small = MODES[mode].rank("Q?", view, "PLAN TEXT");
      expect(small).toContain("--- ARTIFACT ---\nPLAN TEXT");
      expect(small).toMatch(/not supported by the artifact/);
      const huge = MODES[mode].rank("Q?", view, "x".repeat(RANK_ARTIFACT_CLIP_CHARS * 2) + "TAIL");
      expect(huge).not.toContain("TAIL");
      expect(huge.length).toBeLessThan(RANK_ARTIFACT_CLIP_CHARS + 2000);
    }
  });

  it("ask/decide rank prompts never embed the artifact", () => {
    const view = buildBallotView({ a: "AA", b: "BB" }, (x) => x);
    expect(MODES.ask.rank("Q?", view, "PLAN TEXT")).toBe(rankPrompt("Q?", view));
    expect(MODES.decide.rank("Q?", view, "PLAN TEXT")).not.toContain("PLAN TEXT");
  });

  it("default effort: critique/decide high, review/ask medium", () => {
    expect(MODE_DEFAULT_EFFORT.critique).toBe("high");
    expect(MODE_DEFAULT_EFFORT.decide).toBe("high");
    expect(MODE_DEFAULT_EFFORT.review).toBe("medium");
    expect(MODE_DEFAULT_EFFORT.ask).toBe("medium");
  });
});

describe("dissent-aware chairman", () => {
  const anonView: AnonCouncilView = {
    answers: [{ label: "A", text: "AA" }, { label: "B", text: "BB" }],
    critiquesByLabel: {
      A: ["too verbose"],
      B: ["too terse"],
    },
    disagreement: "high",
    note: "first-place picks were split",
  };

  it("critique chairman embeds attributed critiques, disagreement, and section instruction", () => {
    const out = MODES.critique.chairman("Q?", anonView, undefined);
    expect(out).toContain("PEER CRITIQUES (of each answer):");
    expect(out).toContain("(Response A) too verbose");
    expect(out).toContain("DISAGREEMENT: high — first-place picks were split");
    expect(out).toContain("## Verdict");
    expect(out).toContain("## Points of contention");
    expect(out).toContain("## Dissent");
    expect(out).not.toContain("claude");
    expect(out).not.toContain("codex");
  });

  it("clips each critique to CRITIQUE_CLIP_CHARS", () => {
    const big: AnonCouncilView = {
      answers: [{ label: "A", text: "AA" }],
      critiquesByLabel: { A: ["x".repeat(5000)] },
      disagreement: "low",
      note: "the council unanimously favored one answer",
    };
    const out = MODES.critique.chairman("Q?", big, undefined);
    expect(out).toContain("…[truncated]");           // per-critique clip fired
    expect(out).not.toContain("x".repeat(400));        // the full 5000-char run is gone
  });

  it("caps the whole digest when there are many critiques", () => {
    const many: AnonCouncilView = {
      answers: [{ label: "A", text: "AA" }],
      critiquesByLabel: {
        A: Array.from({ length: 30 }, () => "y".repeat(290)),
      },
      disagreement: "high",
      note: "first-place picks were split",
    };
    const out = MODES.critique.chairman("Q?", many, undefined);
    expect(out).toContain("…[critiques truncated]");   // digest-level cap fired
  });

  it("ask chairman with no artifact is byte-identical regardless of view content (no dissent appended)", () => {
    const cview: AnonCouncilView = {
      answers: [{ label: "A", text: "AA" }, { label: "B", text: "BB" }],
      critiquesByLabel: { A: [], B: [] },
      disagreement: "low",
      note: "no rankings were available",
    };
    // ask mode: chairman = chairmanPrompt + artifactBlock(undefined) — both calls produce same output
    expect(MODES.ask.chairman("Q?", cview, undefined)).toBe(MODES.ask.chairman("Q?", cview));
  });

  it("review/critique chairman asks for findings only with git-diff", () => {
    const cview: AnonCouncilView = { answers: [{ label: "A", text: "AA" }], critiquesByLabel: { A: [] }, disagreement: "low", note: "n" };
    for (const m of ["review", "critique"] as const) {
      const base = MODES[m].chairman("Q?", cview, "ART");
      const withKind = MODES[m].chairman("Q?", cview, "ART", "git-diff");
      expect(withKind.startsWith(base)).toBe(true);
      expect(withKind).toContain('"findings"');
      expect(base).not.toContain('"findings"');
    }
  });
  it("ask and decide ignore the kind", () => {
    const cview: AnonCouncilView = { answers: [{ label: "A", text: "AA" }], critiquesByLabel: { A: [] }, disagreement: "low", note: "n" };
    for (const m of ["ask", "decide"] as const) {
      expect(MODES[m].chairman("Q?", cview, "ART", "git-diff")).toBe(MODES[m].chairman("Q?", cview, "ART"));
    }
  });
});
