import { describe, it, expect } from "vitest";
import { buildBallotView, buildAnonCouncilView, LABELS } from "../src/anonymize.js";
import { DissentContext } from "../src/types.js";

describe("buildBallotView", () => {
  const answers: Record<string, string> = { claude: "CA", codex: "CO", gemini: "GE" };

  it("labels all answers A.. and keeps a label->member map", () => {
    const view = buildBallotView(answers, (x) => x); // identity shuffle
    expect(view.labels.map((l) => l.label)).toEqual(["A", "B", "C"]);
    expect(view.labelToMember["A"]).toBe("claude");
    expect(view.labels.find((l) => l.label === "A")!.text).toBe("CA");
  });

  it("applies the injected shuffle to ordering", () => {
    const reverse = <T>(xs: T[]) => [...xs].reverse();
    const view = buildBallotView(answers, reverse);
    expect(view.labelToMember["A"]).toBe("gemini");
    expect(view.labelToMember["C"]).toBe("claude");
  });

  it("exposes enough labels for the member count", () => {
    expect(LABELS.slice(0, 3)).toEqual(["A", "B", "C"]);
  });
});

describe("buildAnonCouncilView", () => {
  const dissent: DissentContext = {
    critiquesByMember: {
      claude: [{ reviewer: "codex", text: "too vague" }],
      codex: [{ reviewer: "claude", text: "off topic" }, { reviewer: "gemini", text: "weak" }],
      gemini: [],
    },
    disagreement: "high",
    note: "majority #1: claude",
  };
  const answers = { claude: "CA", codex: "CO", gemini: "GE" };

  it("labels by rank order and drops member ids and reviewer ids", () => {
    const v = buildAnonCouncilView(["claude", "codex", "gemini"], answers, dissent);
    expect(v.answers).toEqual([
      { label: "A", text: "CA" },
      { label: "B", text: "CO" },
      { label: "C", text: "GE" },
    ]);
    expect(v.critiquesByLabel).toEqual({ A: ["too vague"], B: ["off topic", "weak"], C: [] });
    expect(v.disagreement).toBe("high");
    expect(v.note).toBe("a majority favored one answer");
    const blob = JSON.stringify(v);
    for (const id of ["claude", "codex", "gemini"]) expect(blob).not.toContain(id);
  });

  it("genericizes every note variant without leaking ids", () => {
    const mk = (note: string) =>
      buildAnonCouncilView(["claude"], { claude: "x" }, { critiquesByMember: { claude: [] }, disagreement: "low", note }).note;
    expect(mk("unanimous #1: claude")).toBe("the council unanimously favored one answer");
    expect(mk("split #1 picks: claude, codex")).toBe("first-place picks were split");
    expect(mk("no rankings available")).toBe("no rankings were available");
  });

  it("uses (no answer) for a missing answer", () => {
    const v = buildAnonCouncilView(["claude", "codex"], { claude: "CA" }, {
      critiquesByMember: { claude: [], codex: [] }, disagreement: "low", note: "no rankings available",
    });
    expect(v.answers[1]).toEqual({ label: "B", text: "(no answer)" });
  });
});
