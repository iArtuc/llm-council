import { describe, it, expect } from "vitest";
import { summarizeUsage } from "../src/usage-summary.js";
import { Transcript } from "../src/types.js";

const base: Transcript = {
  runId: "r", question: "q", answers: {}, states: {}, leaderboard: [], debateRounds: [],
  chairmanId: "claude", verdict: "v", errors: [],
};

describe("summarizeUsage", () => {
  it("renders stage wall-clock and per-member totals, tokens only where reported", () => {
    const lines = summarizeUsage({
      ...base,
      stageTimings: [{ stage: "answer", elapsedMs: 72_000 }, { stage: "rank", elapsedMs: 40_000 }, { stage: "chairman", elapsedMs: 35_500 }],
      usage: [
        { stage: "answer", memberId: "claude", ok: true, elapsedMs: 60_000, inputTokens: 40_000, outputTokens: 2_000, costUsd: 0.3 },
        { stage: "rank", memberId: "claude", ok: true, elapsedMs: 30_000, inputTokens: 8_200, outputTokens: 1_100, costUsd: 0.11 },
        { stage: "answer", memberId: "gemini", ok: true, elapsedMs: 70_000 },
        { stage: "rank", memberId: "gemini", ok: false, elapsedMs: 5_000 },
      ],
    });
    expect(lines).toEqual([
      "stages: answer 1m12s · rank 40s · chairman 35s · total 2m27s",
      "claude  2 calls · 1m30s · 48.2k in / 3.1k out · ≈$0.41",
      "gemini  2 calls (1 failed) · 1m15s",
    ]);
  });

  it("counts every CLI call, rank retries included", () => {
    const lines = summarizeUsage({ ...base, usage: [{ stage: "rank", memberId: "codex", ok: true, elapsedMs: 1_000, calls: 2 }] });
    expect(lines).toEqual(["codex  2 calls · 1s"]);
  });

  it("returns nothing for transcripts saved before usage existed", () => {
    expect(summarizeUsage(base)).toEqual([]);
  });
});
