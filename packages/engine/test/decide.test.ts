import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { CouncilEvent, CouncilMember, MemberError } from "../src/types.js";

const FIVE = (v: string) =>
  `## Verdict\n${v}\n\n## Deciding constraint\nC1\n\n## Evidence that would change it\nE1\n\n## Points of contention\nP1\n\n## Dissent\nD1`;

type Calls = Array<{ id: string; kind: string; prompt: string }>;
interface Spec { chair?: string | "throw"; rank?: "bad" | "good" }

function member(calls: Calls, id: string, s: Spec = {}): CouncilMember {
  return mockMember({
    id,
    chunkSize: 7,
    respond: (p) => {
      const isChair = p.includes("You are the chairman");
      const isRepair = p.startsWith("Your previous ranking response was REJECTED");
      const isRank = !isChair && !isRepair && p.includes('"ranking"');
      calls.push({ id, kind: isChair ? "chair" : isRepair ? "repair" : isRank ? "rank" : "answer", prompt: p });
      if (isChair) {
        if (s.chair === "throw") throw new MemberError(id, "exit", "chair boom");
        return s.chair ?? FIVE("Recommend: ship");
      }
      if (isRepair || isRank) {
        if (s.rank === "bad") return "not json at all";
        const only = p.match(/using ONLY these labels: ([A-J, ]+)/);
        const l = only ? only[1].split(", ") : [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
        return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
      }
      return `opening by ${id}`;
    },
  });
}

async function run(spec: Spec | Spec[] = {}, extra: Record<string, unknown> = {}, mode = "decide") {
  const calls: Calls = [];
  const specs = Array.isArray(spec) ? spec : [spec, spec, spec];
  const members = ["claude", "codex", "gemini"].map((id, i) => member(calls, id, specs[i]));
  const events: CouncilEvent[] = [];
  for await (const e of runCouncil({ question: "Q?", members, rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, mode, ...extra } as any)) events.push(e);
  const t = (events.find((e) => e.type === "done") as any).transcript;
  return { calls, events, t };
}

describe("decide verdict sections", () => {
  it("ranked recommendation: seven calls", async () => {
    const { calls, t } = await run({ rank: "good" });
    expect(calls).toHaveLength(7);
    expect(t.outcome).toBe("council_verdict");
    expect(t.verdictSections.disposition).toBe("recommend");
  });
  it("quick hold: four calls", async () => {
    const { calls, t } = await run({ chair: FIVE("Hold: defer launch") }, { quick: true });
    expect(calls).toHaveLength(4);
    expect(t.verdictSections.disposition).toBe("hold");
    expect(t.outcome).toBe("council_verdict");
  });
  it("unranked fallback: ten calls, responses-grounded chair prompt", async () => {
    const { calls, events, t } = await run({ rank: "bad" });
    expect(calls).toHaveLength(10);
    expect((events.find((e) => e.type === "rankings") as any).fallback).toBe("no_valid_ballots");
    expect(t.rankingFallback).toBeTruthy();
    expect(calls.find((c) => c.kind === "chair")!.prompt).toContain("grounded in the responses themselves");
    expect(t.verdictSections.verdict).toBe("Recommend: ship");
  });
  it("chair chunks precede the verdict event and sections match the transcript", async () => {
    const { events, t } = await run({ rank: "good" });
    const vi = events.findIndex((e) => e.type === "chairman_verdict");
    const chunks = events.flatMap((e, i) => (e.type === "member_chunk" && (e as any).stage === "chairman" ? [i] : []));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((i) => i < vi)).toBe(true);
    expect((events[vi] as any).sections).toEqual(t.verdictSections);
  });
  it("prose-only reply stays a verdict", async () => {
    const { calls, t } = await run({ rank: "good", chair: "I lean toward shipping." });
    expect(calls).toHaveLength(7);
    expect(t.outcome).toBe("council_verdict");
    expect(t.verdictSections).toEqual({ verdict: "I lean toward shipping." });
  });
  it("reordered and fenced sections parse", async () => {
    const r = "```markdown\n## Dissent\nD1\n\n## Verdict\nHold: wait\n\n## Evidence that would change it\nE1\n```";
    const { calls, t } = await run({ rank: "good", chair: r });
    expect(calls).toHaveLength(7);
    expect(t.verdictSections).toEqual({ verdict: "Hold: wait", disposition: "hold", evidenceThatWouldChangeIt: "E1", dissent: "D1" });
  });
  it("evidence and dissent only: missing verdict text, no disposition", async () => {
    const { calls, t } = await run({ rank: "good", chair: "## Evidence that would change it\nE1\n\n## Dissent\nD1" });
    expect(calls).toHaveLength(7);
    expect(t.verdictSections).toEqual({ verdict: "Verdict text missing.", evidenceThatWouldChangeIt: "E1", dissent: "D1" });
  });
  it("a throwing chair falls back to the next member", async () => {
    const { t } = await run([{ rank: "good", chair: "throw" }, { rank: "good" }, { rank: "good" }]);
    expect(t.errors.some((e: any) => e.stage === "chairman" && e.memberId === "claude")).toBe(true);
    expect(t.chairmanId).not.toBe("claude");
    expect(t.verdictSections.disposition).toBe("recommend");
  });
  it("critique keeps contention/dissent only", async () => {
    const { t } = await run({ rank: "good", chair: "## Verdict\nV\n\n## Points of contention\nP\n\n## Dissent\nD" }, {}, "critique");
    expect(t.verdictSections).toEqual({ contention: "P", dissent: "D" });
  });
});

describe("evidence chair", () => {
  const ASSESS = "\n\n## Evidence assessment\nStatus: satisfied\nReports: R1\nRationale: 7 < 10";
  it("asks for the assessment, carries the artifact and records a valid result", async () => {
    const { calls, t } = await run({ chair: FIVE("Recommend: ship") + ASSESS }, { evidenceReportIds: ["R1"], artifact: "=== REPORT R1 FILE ===" });
    const chair = calls.filter((c) => c.kind === "chair");
    expect(chair[0].prompt).toContain("## Evidence assessment");
    expect(chair[0].prompt).toContain("R1");
    expect(calls.filter((c) => c.kind === "answer").every((c) => c.prompt.includes("=== REPORT R1 FILE ==="))).toBe(true);
    expect(t.evidenceAssessment.ok).toBe(true);
    expect(t.verdictSections.disposition).toBe("recommend");
    expect(t.verdictSections.dissent).toBe("D1");
  });
  it("leaves a run without evidence ids untouched", async () => {
    const { calls, t } = await run({ chair: FIVE("Recommend: ship") });
    expect(calls.filter((c) => c.kind === "chair")[0].prompt).not.toContain("Evidence assessment");
    expect(t.evidenceAssessment).toBeUndefined();
  });
  it("records why there is no assessment when only one member answers", async () => {
    const calls: Calls = [];
    const fail = mockMember({ id: "codex", respond: () => { throw new MemberError("codex", "exit", "boom"); } });
    const fail2 = mockMember({ id: "gemini", respond: () => { throw new MemberError("gemini", "exit", "boom"); } });
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({ question: "Q?", members: [member(calls, "claude"), fail, fail2], rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, mode: "decide", singleAnswer: "return", evidenceReportIds: ["R1"] } as any)) events.push(e);
    const t = (events.find((e) => e.type === "done") as any).transcript;
    expect(t.outcome).toBe("single_member_answer");
    expect(t.evidenceAssessment).toMatchObject({ ok: false, reason: expect.stringMatching(/one member/) });
  });
  it("records why there is no assessment when every chair attempt fails", async () => {
    const { t } = await run({ rank: "good", chair: "throw" }, { evidenceReportIds: ["R1"] });
    expect(t.outcome).toBe("no_verdict");
    expect(t.evidenceAssessment).toMatchObject({ ok: false, reason: "every chairman attempt failed" });
  });
  it("a malformed reply gets one chair call and a diagnostic, verdict still set", async () => {
    const { calls, t } = await run({ chair: FIVE("Recommend: ship") + "\n\n## Evidence assessment\nStatus: unclear\nReports: R1\nRationale: x" }, { evidenceReportIds: ["R1"] });
    expect(calls.filter((c) => c.kind === "chair")).toHaveLength(1);
    expect(t.evidenceAssessment.ok).toBe(false);
    expect(t.verdict).toBeTruthy();
  });
});
