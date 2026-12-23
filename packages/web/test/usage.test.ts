import { describe, it, expect } from "vitest";
import { UNRANKED_NOTE, summarizeUsage } from "@council/engine";
import { renderUsageHtml, rankingsText, failedText } from "../public/usage.js";

describe("renderUsageHtml", () => {
  it("returns empty string when the transcript has no usage", () => {
    expect(renderUsageHtml({})).toBe("");
    expect(renderUsageHtml({ usage: [], stageTimings: [] })).toBe("");
  });

  it("renders stage wall-clock, per-member totals, tokens and cost", () => {
    const html = renderUsageHtml({
      stageTimings: [{ stage: "answer", elapsedMs: 12_000 }, { stage: "debate", round: 1, elapsedMs: 65_000 }],
      usage: [
        { stage: "answer", memberId: "claude", ok: true, elapsedMs: 10_000, inputTokens: 1200, outputTokens: 300, costUsd: 0.05 },
        { stage: "rank", memberId: "claude", ok: false, elapsedMs: 2_000, inputTokens: 100, outputTokens: 10, costUsd: 0.01 },
        { stage: "answer", memberId: "local-qwen", ok: true, elapsedMs: 5_000 },
      ],
    });
    expect(html).toContain("answer 12s");
    expect(html).toContain("debate 1 1m05s");
    expect(html).toContain("total 1m17s");
    expect(html).toContain("claude");
    expect(html).toContain("2 (1 failed)");
    expect(html).toContain("1.3k / 310");
    expect(html).toContain("$0.06");
    // members without token reports show a dash, not zeros
    expect(html).toMatch(/local-qwen<\/td><td>1<\/td><td>5s<\/td><td>—<\/td><td>—/);
  });

  it("counts every CLI call, rank retries included", () => {
    const html = renderUsageHtml({ usage: [{ stage: "rank", memberId: "codex", ok: true, elapsedMs: 1_000, calls: 2 }] });
    expect(html).toMatch(/codex<\/td><td>2<\/td>/);
  });

  it("escapes member ids", () => {
    const html = renderUsageHtml({ usage: [{ stage: "answer", memberId: "<b>x", ok: true, elapsedMs: 1 }] });
    expect(html).toContain("&lt;b&gt;x");
    expect(html).not.toContain("<b>x");
  });
});

describe("renderUsageHtml parity", () => {
  it("renderUsageHtml matches summarizeUsage on a shared fixture", () => {
    const fixture = {
      stageTimings: [{ stage: "answer", elapsedMs: 12_000 }, { stage: "debate", round: 1, elapsedMs: 65_000 }],
      usage: [
        { stage: "answer", memberId: "claude", ok: true, elapsedMs: 3_000, inputTokens: 1200, outputTokens: 300, costUsd: 0.05 },
        { stage: "rank", memberId: "claude", ok: false, elapsedMs: 2_000, inputTokens: 100, outputTokens: 10, costUsd: 0.01 },
      ],
    };
    const html = renderUsageHtml(fixture);
    const lines = summarizeUsage(fixture as any).join("\n");
    // Each value summarizeUsage prints must appear in the HTML table (formats differ only in wording).
    for (const [inText, inHtml] of [
      ["answer 12s", "answer 12s"], ["debate 1 1m05s", "debate 1 1m05s"], ["total 1m17s", "total 1m17s"],
      ["2 calls (1 failed)", "2 (1 failed)"], ["1.3k in / 310 out", "1.3k / 310"], ["≈$0.06", "$0.06"], ["5s", "5s"],
    ]) {
      expect(lines).toContain(inText);
      expect(html).toContain(inHtml);
    }
  });
});

describe("rankingsText", () => {
  it("shows the engine's unranked note for a fallback event", () => {
    expect(rankingsText({ leaderboard: [], ballots: [], fallback: "no_valid_ballots" })).toBe(UNRANKED_NOTE);
  });
  it("shows the leaderboard otherwise", () => {
    expect(rankingsText({ leaderboard: [{ memberId: "a", points: 1 }], ballots: [] })).toBe("Leaderboard: a (1.00)");
  });
});

describe("failedText", () => {
  it("keeps the unranked note next to the failure", () => {
    expect(failedText({ error: "boom", rankingFallback: "no_valid_ballots" })).toBe(`${UNRANKED_NOTE}\nCouncil failed: boom`);
  });
  it("is the plain failure otherwise", () => {
    expect(failedText({ error: "boom" })).toBe("Council failed: boom");
  });
});
