import { describe, it, expect } from "vitest";
import { MEMBER_IDLE_TIMEOUT_MS, UNRANKED_NOTE } from "@council/engine";
import {
  memberPhase, approachingTimeout, runProgress, collapseThink, tailLines, formatElapsed, STALL_AFTER_MS, rankingsLogLine, rankingsLeaderboard,
} from "../src/interactive/progress.js";
import type { Panel } from "../src/interactive/panel-state.js";

const base: Panel = {
  state: "running", queuedAtMs: 0, startMs: 1000, lastChunkMs: 0, chars: 0,
  firstOutputGraceMs: 300_000, idleMs: 90_000, hardCeilingMs: 1_200_000,
};

describe("memberPhase", () => {
  it("queued / done / failed pass through", () => {
    expect(memberPhase({ ...base, state: "queued" }, 2000)).toBe("queued");
    expect(memberPhase({ ...base, state: "done" }, 2000)).toBe("done");
    expect(memberPhase({ ...base, state: "failed" }, 2000)).toBe("failed");
  });
  it("running with no chars yet is awaiting", () => {
    expect(memberPhase({ ...base, chars: 0 }, 2000)).toBe("awaiting");
  });
  it("running with a recent chunk is streaming", () => {
    expect(memberPhase({ ...base, chars: 10, lastChunkMs: 1900 }, 2000)).toBe("streaming");
  });
  it("running but quiet past STALL_AFTER_MS is stalling", () => {
    expect(memberPhase({ ...base, chars: 10, lastChunkMs: 1000 }, 1000 + STALL_AFTER_MS + 1)).toBe("stalling");
  });
});

describe("approachingTimeout", () => {
  it("false when fresh, true crossing the grace warn ratio (no first output)", () => {
    expect(approachingTimeout({ ...base, chars: 0 }, 1000 + 1000)).toBe(false);
    expect(approachingTimeout({ ...base, chars: 0 }, 1000 + 300_000 * 0.8)).toBe(true);
  });
  it("true crossing the idle warn ratio while streaming", () => {
    expect(approachingTimeout({ ...base, chars: 5, lastChunkMs: 1000 }, 1000 + 90_000 * 0.8)).toBe(true);
  });
  it("false once terminal", () => {
    expect(approachingTimeout({ ...base, state: "done", chars: 5 }, 9_999_999)).toBe(false);
  });
});

describe("STALL_AFTER_MS guard", () => {
  it("is shorter than the engine idle limit", () => {
    expect(STALL_AFTER_MS).toBeLessThan(MEMBER_IDLE_TIMEOUT_MS);
  });
});

describe("runProgress", () => {
  it("counts done/failed of the stage members and computes elapsed", () => {
    const panels = {
      a: { ...base, state: "done" as const }, b: { ...base, state: "failed" as const }, c: { ...base, state: "running" as const },
    };
    const r = runProgress(panels, ["a", "b", "c"], 500, 3000);
    expect(r.done).toBe(2);
    expect(r.total).toBe(3);
    expect(r.elapsedMs).toBe(2500);
  });
  it("total 0 when there are no stage members (chairman stage)", () => {
    expect(runProgress({}, [], 500, 3000).total).toBe(0);
  });
});

describe("collapseThink", () => {
  it("drops completed think blocks and hides an open one", () => {
    expect(collapseThink("a<think>x</think>b").visible).toBe("ab");
    const open = collapseThink("a<think>still going");
    expect(open.thinking).toBe(true);
    expect(open.visible).toBe("a");
  });
});

describe("tailLines & formatElapsed", () => {
  it("tailLines keeps the last n lines", () => {
    expect(tailLines("1\n2\n3\n4", 2)).toBe("3\n4");
  });
  it("formatElapsed: sub-10s one decimal, then seconds, then m+ss", () => {
    expect(formatElapsed(3200)).toBe("3.2s");
    expect(formatElapsed(14000)).toBe("14s");
    expect(formatElapsed(80000)).toBe("1m20s");
  });
});

describe("rankingsLogLine", () => {
  it("returns the unranked note for a fallback event only", () => {
    expect(rankingsLogLine({ type: "rankings", leaderboard: [], ballots: [], fallback: "no_valid_ballots" })).toBe(UNRANKED_NOTE);
    expect(rankingsLogLine({ type: "rankings", leaderboard: [], ballots: [] })).toBeUndefined();
  });
});

describe("rankingsLeaderboard", () => {
  it("leaves the leaderboard unset on a fallback event", () => {
    expect(rankingsLeaderboard({ type: "rankings", leaderboard: [], ballots: [], fallback: "no_valid_ballots" })).toBeNull();
    const lb = [{ memberId: "a", points: 1, firstPlaceVotes: 1 }];
    expect(rankingsLeaderboard({ type: "rankings", leaderboard: lb, ballots: [] })).toBe(lb);
  });
});
