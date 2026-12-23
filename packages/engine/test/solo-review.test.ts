import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { reviewSoloPrompt, soloDiffPrompt } from "../src/modes.js";
import { CANCELLED_ERROR } from "../src/config.js";
import { CouncilEvent, CouncilMember, MemberError } from "../src/types.js";

const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " const a = 1;", "+const risky = eval(x);", " export {};", ""].join("\n");
const good = { path: "src/a.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "const risky = eval(x);", impact: "rce" };
const bad = { ...good, line: 99 };
const block = (o: unknown) => "```json\n" + (typeof o === "string" ? o : JSON.stringify(o)) + "\n```";

const prompts: string[] = [];
function member(id: string, reply: string | (() => string), extra: Partial<CouncilMember> = {}): CouncilMember {
  return { ...mockMember({ id, respond: (p) => { prompts.push(p); return typeof reply === "function" ? reply() : reply; } }), ...extra };
}
async function run(members: CouncilMember[], extra: Record<string, unknown> = {}) {
  prompts.length = 0;
  const events: CouncilEvent[] = [];
  for await (const e of runCouncil({ question: "Q?", members, rounds: 0, chairman: { mode: "voted" }, timeoutMs: 1000, soloReview: true, artifactKind: "git-diff", mode: "review", artifact: PATCH, ...extra } as any)) events.push(e);
  return { events, t: (events.find((e) => e.type === "done") as any).transcript, stages: events.filter((e) => e.type === "stage_start").map((e: any) => e.stage) };
}

describe("solo review", () => {
  it("review: one call, grounded findings, no chair", async () => {
    const { t, stages } = await run([member("codex", `Looks risky.\n\n${block({ findings: [good, bad] })}`)]);
    expect(prompts).toEqual([reviewSoloPrompt("Q?", PATCH)]);
    expect(stages).toEqual(["answer"]);
    expect(t.outcome).toBe("solo_review");
    expect(t.soloReview).toEqual({ memberId: "codex", text: "Looks risky." });
    expect(t.answers.codex).toBe("Looks risky.");
    expect(t.verdict).toBeNull();
    expect(t.chairmanId).toBeNull();
    expect(t.error).toBeUndefined();
    expect(t.findings.items).toHaveLength(1);
    expect(t.findings.dropped).toHaveLength(1);
    expect(t.usage).toHaveLength(1);
    expect(t.usage[0].stage).toBe("answer");
  });
  it("critique uses the critique solo prompt", async () => {
    const { t } = await run([member("codex", `Hm.\n\n${block({ findings: [good] })}`)], { mode: "critique" });
    expect(prompts).toEqual([soloDiffPrompt("critique", "Q?", PATCH)]);
    expect(t.outcome).toBe("solo_review");
  });
  it("empty array, no block, malformed block", async () => {
    expect((await run([member("codex", `ok\n\n${block({ findings: [] })}`)])).t.findings).toEqual({ items: [], dropped: [] });
    for (const reply of ["just prose", `prose\n\n${block("{not json")}`]) {
      const { t } = await run([member("codex", reply)]);
      expect(t.outcome).toBe("solo_review");
      expect(t.findings.parseError).toBeTruthy();
    }
  });
  it("findings-only reply fails", async () => {
    const { t, events } = await run([member("codex", block({ findings: [good] }))]);
    expect(t.outcome).toBe("failed");
    expect(t.answers).toEqual({});
    expect(t.errors[0].kind).toBe("empty");
    expect(t.error).toBe("reviewer returned only a findings block, no review");
    expect(t.soloReview).toBeUndefined();
    expect(events.some((e) => e.type === "member_error")).toBe(true);
  });
  it("indented findings-only reply fails; indented terminal block after prose is extracted", async () => {
    const indented = block({ findings: [good] }).replace(/^/gm, "  ");
    const { t } = await run([member("codex", indented)]);
    expect(t.outcome).toBe("failed");
    expect(t.errors[0].kind).toBe("empty");
    const ok = (await run([member("codex", `Looks risky.\n\n${indented}`)])).t;
    expect(ok.soloReview.text).toBe("Looks risky.");
    expect(ok.findings.items).toHaveLength(1);
  });
  it("timeout fails, pre-aborted cancels", async () => {
    const boom = member("codex", () => { throw new MemberError("codex", "timeout", "idle"); });
    expect((await run([boom])).t.outcome).toBe("failed");
    const ac = new AbortController();
    ac.abort();
    const { t } = await run([member("codex", "x")], { signal: ac.signal });
    expect(t.outcome).toBe("cancelled");
    expect(t.error).toBe(CANCELLED_ERROR);
  });
  it("strips think blocks before extracting findings", async () => {
    const { t } = await run([member("local-deepseek", `<think>{ "findings": "x" }</think>Fine.\n\n${block({ findings: [good] })}`, { reasoning: true })]);
    expect(t.soloReview?.text).toBe("Fine.");
    expect(t.findings.items).toHaveLength(1);
  });
  it("is ignored for two members, ask mode or no artifactKind", async () => {
    const two = await run([member("a", "ans a"), member("b", "ans b")]);
    expect(two.stages).toContain("chairman");
    expect(two.t.soloReview).toBeUndefined();
    const ask = await run([member("a", "ans")], { mode: "ask", singleAnswer: "return" });
    expect(ask.t.outcome).toBe("single_member_answer");
    const nokind = await run([member("a", "ans")], { artifactKind: undefined, singleAnswer: "return" });
    expect(nokind.t.outcome).toBe("single_member_answer");
  });
  it("quick ignores the answer cutoff", async () => {
    const { t } = await run([member("codex", `ok\n\n${block({ findings: [] })}`)], { quick: true, answerCutoffMs: 0 });
    expect(t.outcome).toBe("solo_review");
    expect(t.quick).toBe(true);
  });
});

describe("solo findings result status", () => {
  const statusOf = async (reply: string | (() => string)) => {
    const r = await run([member("codex", reply)]);
    expect(prompts).toHaveLength(1);
    return r.t;
  };
  it("classifies every reply shape", async () => {
    expect((await statusOf(`ok\n\n${block({ findings: [] })}`)).findingsResultStatus).toBe("empty");
    expect((await statusOf(`ok\n\n${block({ findings: [good] })}`)).findingsResultStatus).toBe("retained");
    expect((await statusOf(`ok\n\n${block({ findings: [good, bad] })}`)).findingsResultStatus).toBe("partially_rejected");
    expect((await statusOf(`ok\n\n${block({ findings: [bad] })}`)).findingsResultStatus).toBe("all_rejected");
    const prose = await statusOf("just prose");
    expect(prose.outcome).toBe("solo_review");
    expect(prose.findingsResultStatus).toBe("unavailable");
  });
  it("a findings-only reply fails as unavailable", async () => {
    const t = await statusOf(block({ findings: [good] }));
    expect(t.outcome).toBe("failed");
    expect(t.findingsResultStatus).toBe("unavailable");
  });
  it("a failed member is unavailable", async () => {
    const t = await statusOf(() => { throw new MemberError("codex", "exit", "boom"); });
    expect(t.findingsResultStatus).toBe("unavailable");
  });
});
