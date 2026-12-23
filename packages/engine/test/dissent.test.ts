import { describe, it, expect } from "vitest";
import { disagreementNote, buildDissentContext, parseVerdictSections, parseDecideSections, extractEvidenceAssessment } from "../src/dissent.js";
import { Ballot } from "../src/types.js";

const b = (reviewer: string, order: string[], critiques: Record<string, string> = {}): Ballot => ({ reviewer, order, critiques });

describe("chair reply parsing: hostile and wrapped replies", () => {
  it("long runs of spaces, stars or hashes parse in linear time", () => {
    const pad = (c: string) => c.repeat(20_000);
    const t0 = performance.now();
    for (const c of [" ", "*", "#", " #"]) {
      for (const raw of [`## ${pad(c)}x:y`, `## Verdict${pad(c)}x`, `Recommend:${pad(c)}\nx`, `x\n## Evidence assessment\n${pad(c)}x\nStatus: ${pad(c)}x`]) {
        parseVerdictSections(raw);
        parseDecideSections(raw);
        extractEvidenceAssessment(raw, ["R1"]);
      }
    }
    expect(performance.now() - t0).toBeLessThan(1000);
  });
  it.each(["## Verdict", "##Verdict:", "### verdict ##", "  ## Verdict :  ## "])("still reads the heading %j", (h) => {
    expect(parseDecideSections(`${h}\nHold: wait\n\n## Dissent\nD1`)).toEqual({ verdict: "Hold: wait", disposition: "hold", dissent: "D1" });
  });
  it("a fenced decide reply after a line of prose still splits into sections", () => {
    const r = parseDecideSections("Here is my decision:\n\n```markdown\n## Verdict\nRecommend: ship\n\n## Dissent\nD1\n```");
    expect(r).toEqual({ verdict: "Recommend: ship", disposition: "recommend", dissent: "D1" });
  });
  it("a trailing fenced example does not replace a verdict given outside it", () => {
    const raw = "## Verdict\nHold: wait\n\n```\n## Verdict\nRecommend: ship\n```";
    expect(parseDecideSections(raw).disposition).toBe("hold");
  });
});

describe("disagreementNote", () => {
  it("unanimous when all first picks agree", () => {
    expect(disagreementNote([b("a", ["x", "y"]), b("c", ["x", "y"])])).toBe("unanimous #1: x");
  });
  it("majority when a strict majority agrees", () => {
    expect(disagreementNote([b("a", ["x"]), b("c", ["x"]), b("d", ["y"])])).toBe("majority #1: x");
  });
  it("split when no majority", () => {
    expect(disagreementNote([b("a", ["x"]), b("c", ["y"]), b("d", ["z"])])).toMatch(/^split #1 picks: /);
  });
  it("empty ballots -> no rankings", () => {
    expect(disagreementNote([])).toBe("no rankings available");
  });
});

describe("buildDissentContext", () => {
  it("collects attributed peer critiques, excluding self, dropping empties", () => {
    const ballots = [
      b("claude", ["codex", "claude"], { codex: "too terse", claude: "" }),
      b("codex", ["codex", "claude"], { claude: "good detail", codex: "  " }),
    ];
    const ctx = buildDissentContext(ballots, ["claude", "codex"]);
    expect(ctx.critiquesByMember["codex"]).toEqual([{ reviewer: "claude", text: "too terse" }]);
    expect(ctx.critiquesByMember["claude"]).toEqual([{ reviewer: "codex", text: "good detail" }]);
    expect(ctx.disagreement).toBe("low"); // both ranked codex #1
    expect(ctx.note).toBe("unanimous #1: codex");
  });
  it("handles empty ballots", () => {
    const ctx = buildDissentContext([], ["a", "b"]);
    expect(ctx.critiquesByMember).toEqual({ a: [], b: [] });
    expect(ctx.note).toBe("no rankings available");
  });
});

describe("parseVerdictSections", () => {
  const full = "## Verdict\nUse a monorepo.\n\n## Points of contention\nGemini worried about scaling.\n\n## Dissent\nCodex preferred polyrepo for big teams.";
  it("splits the 3 sections", () => {
    const s = parseVerdictSections(full);
    expect(s.verdict).toBe("Use a monorepo.");
    expect(s.contention).toBe("Gemini worried about scaling.");
    expect(s.dissent).toBe("Codex preferred polyrepo for big teams.");
  });
  it("maps by keyword regardless of order", () => {
    const s = parseVerdictSections("## Dissent\nD\n\n## Verdict\nV\n\n## Points of contention\nC");
    expect(s.verdict).toBe("V");
    expect(s.contention).toBe("C");
    expect(s.dissent).toBe("D");
  });
  it("accepts ### and a trailing colon", () => {
    const s = parseVerdictSections("### Verdict:\nV\n### Dissent:\nNone.");
    expect(s.verdict).toBe("V");
    expect(s.dissent).toBe("None.");
  });
  it("folds preamble into verdict when no verdict header", () => {
    const s = parseVerdictSections("Here it is.\n\n## Dissent\nNone.");
    expect(s.verdict).toBe("Here it is.");
    expect(s.dissent).toBe("None.");
  });
  it("returns whole text as verdict when no recognized header", () => {
    expect(parseVerdictSections("Just an answer.")).toEqual({ verdict: "Just an answer." });
  });
  it("strips a single outer code fence", () => {
    const s = parseVerdictSections("```markdown\n## Verdict\nV\n```");
    expect(s.verdict).toBe("V");
  });
});

describe("parseDecideSections", () => {
  const five = "## Verdict\nRecommend: ship v2\n\n## Deciding constraint\nC\n\n## Evidence that would change it\nE\n\n## Points of contention\nP\n\n## Dissent\nD";
  const full = { verdict: "Recommend: ship v2", disposition: "recommend", decidingConstraint: "C", evidenceThatWouldChangeIt: "E", contention: "P", dissent: "D" };
  it("parses all five in order", () => expect(parseDecideSections(five)).toEqual(full));
  it("parses the five reordered", () => {
    const r = "## Dissent\nD\n\n## Points of contention\nP\n\n## Evidence that would change it\nE\n\n## Deciding constraint\nC\n\n## Verdict\nRecommend: ship v2";
    expect(parseDecideSections(r)).toEqual(full);
  });
  it("accepts H3, caps and colon", () => {
    expect(parseDecideSections("### verdict:\nV\n### DECIDING CONSTRAINT:\nC")).toEqual({ verdict: "V", decidingConstraint: "C" });
  });
  it("strips a fence around the whole reply", () => {
    expect(parseDecideSections("```markdown\n" + five + "\n```")).toEqual(full);
  });
  it("does not unwrap when the first opener and last closer belong to different blocks", () => {
    const s = parseDecideSections("```\nRecommend: sample\n```\n\n## Verdict\nHold: real\n\n```\nexample\n```");
    expect(s.disposition).toBe("hold");
    expect(s.verdict).toContain("Hold: real");
  });
  it("a shorter fence line does not close a longer fence", () => {
    const s = parseDecideSections("## Verdict\nHold: wait\n\n````\n```\n## Dissent\nfake\n```\n````\n\n## Dissent\nreal");
    expect(s.dissent).toBe("real");
    expect(s.verdict).toContain("fake");
  });
  it("a closer with an info string does not close a fence", () => {
    expect(parseDecideSections("## Verdict\nV\n```\n```js\n## Dissent\nfake\n```\n## Dissent\nreal").dissent).toBe("real");
  });
  it("unwraps a longer enclosing fence that contains a shorter one", () => {
    const s = parseDecideSections("````markdown\n## Verdict\nHold: x\n```\ncode\n```\n## Dissent\nD\n````");
    expect(s).toMatchObject({ disposition: "hold", dissent: "D" });
  });
  it("accepts optional closing hashes", () => {
    expect(parseDecideSections("## Verdict ##\nV\n### Deciding constraint ###\nC")).toEqual({ verdict: "V", decidingConstraint: "C" });
  });
  it("ignores headings inside code blocks", () => {
    const s = parseDecideSections("## Verdict\nHold: wait\n\n```\n## Dissent\nfake\n```\n\n## Dissent\nreal");
    expect(s.dissent).toBe("real");
    expect(s.verdict).toContain("fake");
    expect(s.disposition).toBe("hold");
  });
  it("first nonblank body wins per heading", () => {
    expect(parseDecideSections("## Verdict\nV\n## Dissent\n\n## Dissent\nD2").dissent).toBe("D2");
    expect(parseDecideSections("## Verdict\nV\n## Dissent\nD1\n## Dissent\nD2").dissent).toBe("D1");
  });
  it("preamble stands in for a blank verdict", () => {
    expect(parseDecideSections("Pre\n\n## Verdict\n\n## Deciding constraint\nC")).toEqual({ verdict: "Pre", decidingConstraint: "C" });
  });
  it("prose-only reply is the verdict", () => {
    expect(parseDecideSections("Just prose, we recommend X.")).toEqual({ verdict: "Just prose, we recommend X." });
  });
  it("missing verdict text", () => {
    expect(parseDecideSections("## Evidence that would change it\nE\n\n## Dissent\nD")).toEqual({ verdict: "Verdict text missing.", evidenceThatWouldChangeIt: "E", dissent: "D" });
  });
  it.each([
    ["## Verdict\n**Hold:** wait for load test", "hold"],
    ["## Verdict\n- recommend: ship", "recommend"],
    ["## Verdict\n> _Recommend:_ go", "recommend"],
    ["## Verdict\n**Hold**: defer", "hold"],
  ])("disposition from %j", (raw, d) => expect(parseDecideSections(raw).disposition).toBe(d));
  it.each(["Hold:", "Hold:   ", "We recommend X", "Recommendation: X"])("no disposition for %j", (v) => {
    expect("disposition" in parseDecideSections(`## Verdict\n${v}`)).toBe(false);
  });
});

describe("extractEvidenceAssessment", () => {
  const IDS = ["R1", "R2"];
  const reply = (disp: string, ev: string | null) =>
    `## Verdict\n${disp}: because\n\n## Deciding constraint\nC1\n\n## Evidence that would change it\nE1\n\n## Points of contention\nP1\n\n## Dissent\nD1` +
    (ev === null ? "" : `\n\n## Evidence assessment\n${ev}`);
  const sec = (status: string, reports = "R1", rationale = "7 minutes is under 10") => `Status: ${status}\nReports: ${reports}\nRationale: ${rationale}`;
  const ex = (raw: string) => extractEvidenceAssessment(raw, IDS).result;

  it("accepts the valid disposition and status pairs", () => {
    expect(ex(reply("Recommend", sec("satisfied")))).toEqual({ ok: true, status: "satisfied", reports: ["R1"], rationale: "7 minutes is under 10" });
    expect(ex(reply("Hold", sec("not_satisfied"))).ok).toBe(true);
    expect(ex(reply("Hold", sec("unclear"))).ok).toBe(true);
    expect(ex(reply("Hold", sec("satisfied"))).ok).toBe(true);
  });
  it("rejects a Recommend that is not satisfied", () => {
    expect(ex(reply("Recommend", sec("not_satisfied"))).ok).toBe(false);
    expect(ex(reply("Recommend", sec("unclear"))).ok).toBe(false);
  });
  it("rejects unknown ids, missing fields and an unknown status", () => {
    expect(ex(reply("Hold", sec("unclear", "R3"))).ok).toBe(false);
    expect(ex(reply("Hold", "Status: unclear\nRationale: x")).ok).toBe(false);
    expect(ex(reply("Hold", sec("unclear", "R1", "  "))).ok).toBe(false);
    expect(ex(reply("Hold", sec("pass"))).ok).toBe(false);
  });
  it("rejects a verdict without a disposition prefix, a missing section and a fenced-only section", () => {
    expect(ex(reply("Maybe", sec("unclear"))).ok).toBe(false);
    expect(ex(reply("Hold", null)).ok).toBe(false);
    expect(ex(reply("Hold", null) + "\n\n```\n## Evidence assessment\n" + sec("unclear") + "\n```").ok).toBe(false);
  });
  it("rejects a duplicated Status, Reports or Rationale field", () => {
    expect(ex(reply("Hold", sec("unclear") + "\nStatus: satisfied"))).toMatchObject({ ok: false, reason: expect.stringMatching(/Status/) });
    expect(ex(reply("Hold", sec("unclear") + "\nReports: R2")).ok).toBe(false);
    expect(ex(reply("Hold", sec("unclear") + "\nRationale: again")).ok).toBe(false);
  });
  it("ignores field lines inside a fenced block under the heading", () => {
    expect(ex(reply("Hold", "```\n" + sec("unclear") + "\n```")).ok).toBe(false);
    expect(ex(reply("Hold", "```\nStatus: satisfied\n```\n" + sec("unclear")))).toMatchObject({ ok: true, status: "unclear" });
  });
  it("returns prose without the section so dissent stays clean", () => {
    const { prose } = extractEvidenceAssessment(reply("Hold", sec("unclear")), IDS);
    expect(parseDecideSections(prose).dissent).toBe("D1");
    expect(prose).not.toContain("Evidence assessment");
  });
});
