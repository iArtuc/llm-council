import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// @ts-expect-error plain browser JS module, no types
import { createRunLifecycle } from "../public/run-lifecycle.js";
// @ts-expect-error plain browser JS module, no types
import { memberSelectionError, skippedLines, singleAnswerView } from "../public/start-view.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("start view helpers", () => {
  it("memberSelectionError needs at least one member", () => {
    expect(memberSelectionError([])).toBe("select at least 1 member");
    expect(memberSelectionError(["claude"])).toBeNull();
  });
  it("zero selections send no POST and one selection sends one", async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ runId: "run-1" }) }));
    const lc = createRunLifecycle({
      fetch, EventSource: class { close() {} }, setTimeout, clearTimeout, onState: () => {}, onEvent: () => {},
    });
    // the page's guard: submit only when there is no selection error
    for (const ids of [[], ["claude"]]) if (!memberSelectionError(ids)) lc.submit({ members: ids });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("skippedLines keeps markup literal", () => {
    expect(skippedLines([{ memberId: "local-qwen", reason: "<b>x</b>" }])).toEqual(["Skipped local-qwen: <b>x</b>"]);
  });
  it("singleAnswerView labels a single-member answer and ignores a verdict", () => {
    expect(singleAnswerView({ outcome: "single_member_answer", singleMemberAnswer: { memberId: "claude", text: "hi" } }))
      .toEqual({ memberId: "claude", heading: "Single-member answer (claude)", text: "hi" });
    expect(singleAnswerView({ outcome: "council_verdict", verdict: "v" })).toBeNull();
  });
});
