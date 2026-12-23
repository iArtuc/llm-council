import { describe, it, expect } from "vitest";
import type { RunRecord } from "@council/engine";
import { filterRuns } from "../src/log-filter.js";

const rec = (runId: string, timestamp: string, over: Partial<RunRecord> & { verdict?: string | null; single?: string } = {}): RunRecord => ({
  runId, timestamp, mode: over.mode ?? "ask", effort: "medium", members: over.members ?? ["claude", "codex"],
  question: over.question ?? "Q",
  transcript: {
    runId, question: "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude",
    verdict: over.verdict === undefined ? "V" : over.verdict, errors: [],
    ...(over.single ? { outcome: "single_member_answer" as const, singleMemberAnswer: { memberId: "claude", text: over.single } } : {}),
  },
});
const ids = (rs: RunRecord[]) => rs.map((r) => r.runId);
const NOW = Date.parse("2026-12-20T12:00:00.000Z");

describe("filterRuns", () => {
  it("finds a match older than the newest 20", () => {
    const rs = Array.from({ length: 25 }, (_, i) => rec(`r${String(i).padStart(2, "0")}`, `2026-12-${String(25 - i).padStart(2, "0")}T00:00:00.000Z`, i === 24 ? { question: "the zebra" } : {}));
    expect(ids(filterRuns(rs, { search: "zebra" }, NOW))).toEqual(["r24"]);
  });

  it("searches the verdict past 100 chars, ignores case and matches literally", () => {
    const rs = [rec("a", "2026-12-01T00:00:00.000Z", { verdict: "x".repeat(150) + " zebra a.b" })];
    expect(ids(filterRuns(rs, { search: "ZEBRA" }, NOW))).toEqual(["a"]);
    expect(ids(filterRuns(rs, { search: "a.b" }, NOW))).toEqual(["a"]);
    expect(ids(filterRuns(rs, { search: "a.c" }, NOW))).toEqual([]);
    expect(ids(filterRuns([rec("b", "2026-12-01T00:00:00.000Z", { verdict: "axb" })], { search: "a.b" }, NOW))).toEqual([]);
  });

  it("searches a single-member answer", () => {
    expect(ids(filterRuns([rec("s", "2026-12-01T00:00:00.000Z", { verdict: null, single: "lone zebra" })], { search: "zebra" }, NOW))).toEqual(["s"]);
  });

  it("ANDs mode and member", () => {
    const rs = [
      rec("a", "2026-12-03T00:00:00.000Z", { mode: "decide", members: ["codex"] }),
      rec("b", "2026-12-02T00:00:00.000Z", { mode: "decide", members: ["claude"] }),
      rec("c", "2026-12-01T00:00:00.000Z", { mode: "ask", members: ["codex"] }),
    ];
    expect(ids(filterRuns(rs, { mode: "decide", member: "codex" }, NOW))).toEqual(["a"]);
  });

  it("--since date is inclusive from UTC midnight", () => {
    const rs = [rec("in", "2026-12-01T00:00:00.000Z"), rec("out", "2026-11-30T23:59:59.999Z")];
    expect(ids(filterRuns(rs, { since: { dateMs: Date.UTC(2026, 11, 1) } }, NOW))).toEqual(["in"]);
  });

  it("--since Nd is a rolling window", () => {
    const h = (n: number) => new Date(NOW - n * 3600_000).toISOString();
    const rs = [rec("in", h(47)), rec("out", h(49))];
    expect(ids(filterRuns(rs, { since: { days: 2 } }, NOW))).toEqual(["in"]);
  });

  it("limit caps after filtering, keeping the given order", () => {
    const rs = [rec("c", "t"), rec("b", "t"), rec("a", "t")];
    expect(ids(filterRuns(rs, { limit: 2 }, NOW))).toEqual(["c", "b"]);
  });

  it("matches a member that failed (saved roster), and tolerates legacy records", () => {
    const legacy = rec("old", "2026-12-01T00:00:00.000Z", { members: ["claude", "gemini"] });
    delete (legacy.transcript as any).errors;
    expect(ids(filterRuns([legacy], { member: "gemini" }, NOW))).toEqual(["old"]);
  });
});
