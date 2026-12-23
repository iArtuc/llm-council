import { describe, it, expect } from "vitest";
import { selectChairman } from "../src/chairman.js";
import { LeaderboardEntry, MemberState, MemberId } from "../src/types.js";

const lb = (...ids: MemberId[]): LeaderboardEntry[] =>
  ids.map((memberId, i) => ({ memberId, points: ids.length - i, firstPlaceVotes: 0 }));

const states = (o: Record<MemberId, MemberState>) => o;

describe("selectChairman", () => {
  it("fixed: returns configured id when ok", () => {
    const r = selectChairman({ mode: "fixed", id: "claude" }, lb("codex", "claude"), states({ claude: "ok", codex: "ok" }), "claude");
    expect(r).toBe("claude");
  });

  it("fixed: falls back to next-ranked eligible when configured id failed", () => {
    // Spec: fallback is next-ranked eligible THEN configured default.
    // codex is top-ranked and ok, so it should win over default "claude".
    const r = selectChairman({ mode: "fixed", id: "gemini" }, lb("codex", "claude"), states({ claude: "ok", codex: "ok", gemini: "failed" }), "claude");
    expect(r).toBe("codex"); // top-ranked eligible beats default
  });

  it("fixed: falls back to default when no ranked member is eligible", () => {
    // All ranked members failed; default "claude" (not in leaderboard) is ok.
    const r = selectChairman({ mode: "fixed", id: "gemini" }, lb("codex"), states({ claude: "ok", codex: "failed", gemini: "failed" }), "claude");
    expect(r).toBe("claude"); // default used since ranked codex failed
  });

  it("voted: returns top eligible leaderboard member", () => {
    const r = selectChairman({ mode: "voted" }, lb("codex", "claude"), states({ claude: "ok", codex: "ok" }), "claude");
    expect(r).toBe("codex");
  });

  it("voted: skips failed top member to next eligible", () => {
    const r = selectChairman({ mode: "voted" }, lb("codex", "claude"), states({ claude: "ok", codex: "failed" }), "claude");
    expect(r).toBe("claude");
  });

  it("returns null when nobody is eligible", () => {
    const r = selectChairman({ mode: "voted" }, lb("codex"), states({ codex: "failed" }), "claude");
    expect(r).toBeNull();
  });
});
