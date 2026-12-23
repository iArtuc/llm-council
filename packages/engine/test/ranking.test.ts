import { describe, it, expect } from "vitest";
import { parseRanking, aggregate } from "../src/ranking.js";
import { Ballot } from "../src/types.js";

const labelToMember = { A: "claude", B: "codex", C: "gemini" };

describe("parseRanking", () => {
  it("parses valid JSON and de-anonymizes to member ids", () => {
    const raw = JSON.stringify({ ranking: ["B", "A", "C"], critiques: { A: "ok", B: "best", C: "weak" } });
    const b = parseRanking("codex", raw, labelToMember);
    expect(b.order).toEqual(["codex", "claude", "gemini"]);
    expect(b.critiques["codex"]).toBe("best");
  });

  it("extracts JSON embedded in prose", () => {
    const raw = "Here is my answer:\n```json\n" + JSON.stringify({ ranking: ["A", "B", "C"], critiques: {} }) + "\n```";
    expect(parseRanking("x", raw, labelToMember).order).toEqual(["claude", "codex", "gemini"]);
  });

  it("throws invalid when a label is missing", () => {
    const raw = JSON.stringify({ ranking: ["A", "B"], critiques: {} });
    expect(() => parseRanking("x", raw, labelToMember)).toThrowError(/missing|invalid/i);
  });

  it("throws invalid on duplicate labels", () => {
    const raw = JSON.stringify({ ranking: ["A", "A", "B"], critiques: {} });
    expect(() => parseRanking("x", raw, labelToMember)).toThrowError(/dupl|invalid/i);
  });

  it("throws parse when not JSON", () => {
    expect(() => parseRanking("x", "no json here", labelToMember)).toThrowError(/parse|json/i);
  });

  it("recovers JSON corrupted by raw newlines inside string values (CLI line-wrap)", () => {
    const raw = '{"ranking": ["A", "B", "C"], "critiques": {"A": "good detailed \nanswer", "B": "ok", "C": "weak"}}';
    expect(parseRanking("x", raw, labelToMember).order).toEqual(["claude", "codex", "gemini"]);
  });
});

describe("aggregate", () => {
  it("ranks by Borda points then first-place votes", () => {
    const ballots: Ballot[] = [
      { reviewer: "claude", order: ["codex", "claude", "gemini"], critiques: {} },
      { reviewer: "gemini", order: ["codex", "gemini", "claude"], critiques: {} },
    ];
    const lb = aggregate(ballots, ["claude", "codex", "gemini"]);
    expect(lb[0].memberId).toBe("codex");
    expect(lb[0].firstPlaceVotes).toBe(2);
  });

  it("breaks point ties by first-place votes then id order", () => {
    const ballots: Ballot[] = [
      { reviewer: "r1", order: ["a", "b"], critiques: {} },
      { reviewer: "r2", order: ["b", "a"], critiques: {} },
    ];
    const lb = aggregate(ballots, ["a", "b"]);
    expect(lb.map((e) => e.memberId)).toEqual(["a", "b"]); // tie -> stable id order
  });

  it("normalizes by ballots-ranking-each-candidate so extra appearances don't inflate", () => {
    // Reviewer "a" failed (no ballot). Surviving reviewers each self-exclude, so
    // "a" is ranked by 3 ballots while b/c/d are ranked by 2 each. "a" is always
    // middle; raw Borda would give a=3 > c=2, favoring the extra-appearance answer.
    const ballots: Ballot[] = [
      { reviewer: "b", order: ["c", "a", "d"], critiques: {} },
      { reviewer: "c", order: ["b", "a", "d"], critiques: {} },
      { reviewer: "d", order: ["b", "a", "c"], critiques: {} },
    ];
    const lb = aggregate(ballots, ["a", "b", "c", "d"]);
    const score = (id: string) => lb.find((e) => e.memberId === id)!.points;
    // a appears 3x, always middle → mean 1.0; c appears 2x (one top-of-2, one bottom) → 1.0.
    expect(score("a")).toBeCloseTo(1.0);
    expect(score("c")).toBeCloseTo(1.0);
    // b is top twice of 2-candidate-excess ballots → highest mean.
    expect(lb[0].memberId).toBe("b");
    // a is NOT ranked above c on merit (raw Borda would have: a=3 > c=2).
    expect(score("a")).toBeLessThanOrEqual(score("c") + 1e-9);
  });

  it("gives a member no ballot ranked the middle score, not last place", () => {
    // Only "a" returned a ballot; self-exclusion means nobody judged a's own answer.
    const lb = aggregate([{ reviewer: "a", order: ["b", "c"], critiques: {} }], ["a", "b", "c"]);
    expect(lb.map((e) => [e.memberId, e.points])).toEqual([["b", 1], ["a", 0.5], ["c", 0]]);
    expect(aggregate([], ["a", "b"]).map((e) => e.points)).toEqual([0, 0]);
  });
});
