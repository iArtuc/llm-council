import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { CouncilEvent, CouncilMember, MemberError } from "../src/types.js";
import { MAX_ROUNDS, MEMBER_FIRST_OUTPUT_GRACE_MS, MEMBER_IDLE_TIMEOUT_MS } from "../src/config.js";

// A scripted member: plain answer; valid ranking putting label A first; chairman synthesis.
function scripted(id: string, top: string, answer = `ans-${id}`): CouncilMember {
  return mockMember({
    id,
    respond: (prompt) => {
      if (prompt.includes("council chairman")) return `VERDICT by ${id}`;
      if (prompt.includes("Rank them best-first")) {
        // Extract the actual labels present in the rank prompt (### Response X lines).
        const labels = [...prompt.matchAll(/### Response ([A-J])/g)].map((m) => m[1]);
        const ranking = JSON.stringify(labels);
        const critiques = labels.map((l) => `"${l}":"ok"`).join(",");
        return "```json\n" + `{"ranking":${ranking},"critiques":{${critiques}}}` + "\n```";
      }
      if (prompt.includes("council debate")) return '```json\n{"rebuttal":"r","revised":"rev-' + id + '"}\n```';
      return answer;
    },
  });
}

async function collect(gen: AsyncIterable<CouncilEvent>): Promise<CouncilEvent[]> {
  const out: CouncilEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

const ids = (m: CouncilMember[]) => m.map((x) => x.id);

describe("runCouncil", () => {
  const members = [scripted("claude", "A"), scripted("codex", "A"), scripted("gemini", "A")];

  it("single pass, fixed chairman: emits stages and a verdict", async () => {
    const events = await collect(
      runCouncil({
        question: "Q",
        members,
        rounds: 0,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x, // deterministic: label A -> first member
      }),
    );
    const types = events.map((e) => e.type);
    expect(types).toContain("member_answer");
    expect(types).toContain("rankings");
    expect(types).not.toContain("debate_round"); // rounds: 0
    const verdict = events.find((e) => e.type === "chairman_verdict") as any;
    expect(verdict.memberId).toBe("claude");
    expect(verdict.text).toContain("VERDICT");
    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.verdict).toContain("VERDICT");
  });

  it("continues when one member fails Stage 1 (failure isolation)", async () => {
    const failing = mockMember({
      id: "codex",
      respond: () => {
        throw new MemberError("codex", "exit", "down");
      },
    });
    const events = await collect(
      runCouncil({
        question: "Q",
        members: [scripted("claude", "A"), failing, scripted("gemini", "A")],
        rounds: 0,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );
    expect(events.some((e) => e.type === "member_error" && (e as any).memberId === "codex")).toBe(true);
    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.states.codex).toBe("failed");
    expect(done.transcript.verdict).toContain("VERDICT"); // still produced
  });

  it("runs N debate rounds and replaces answers with revisions", async () => {
    const events = await collect(
      runCouncil({
        question: "Q",
        members,
        rounds: 1,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );
    const debate = events.find((e) => e.type === "debate_round") as any;
    expect(debate.round).toBe(1);
    expect(debate.answers.claude).toBe("rev-claude");
  });

  it("voted chairman uses the leaderboard winner", async () => {
    // shuffle identity => every reviewer ranks label A first => first member (claude) wins.
    const events = await collect(
      runCouncil({
        question: "Q",
        members,
        rounds: 0,
        chairman: { mode: "voted" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );
    const verdict = events.find((e) => e.type === "chairman_verdict") as any;
    expect(verdict.memberId).toBe("claude");
  });

  it("aborts cleanly when quorum (>=2 ok) is not met in Stage 1", async () => {
    const fail = (id: string) =>
      mockMember({ id, respond: () => { throw new MemberError(id, "exit", "x"); } });
    const events = await collect(
      runCouncil({
        question: "Q",
        members: [scripted("claude", "A"), fail("codex"), fail("gemini")],
        rounds: 0,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );
    // Only 1 ok member -> below quorum -> still synthesize over the single answer (per spec short-circuit).
    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.verdict).toContain("VERDICT");
  });

  it("pre-aborted signal: all members fail, done emitted with verdict === null and no ok members", async () => {
    // Create an already-aborted signal
    const ac = new AbortController();
    ac.abort();

    // Members that check signal.aborted and throw MemberError(timeout)
    const cancelMembers = ["alpha", "beta", "gamma"].map((id) =>
      mockMember({
        id,
        respond: () => `ans-${id}`, // never reached; ask() checks signal first
      }),
    );

    const events = await collect(
      runCouncil({
        question: "Q",
        members: cancelMembers,
        rounds: 0,
        chairman: { mode: "fixed", id: "alpha" },
        timeoutMs: 5000,
        shuffle: (x) => x,
        signal: ac.signal,
      }),
    );

    const done = events.find((e) => e.type === "done") as any;
    expect(done).toBeDefined();
    expect(done.transcript.verdict).toBeNull();
    // All members should have failed (no ok members)
    const okCount = Object.values(done.transcript.states as Record<string, string>).filter(
      (s) => s === "ok",
    ).length;
    expect(okCount).toBe(0);
    // Fix D+C: cancelled run has error field set
    expect(done.transcript.error).toBe("council cancelled");
  });

  // Fix A: duplicate member ids produce only one entry
  it("duplicate member ids: deduped to single entry in answers and leaderboard", async () => {
    // Pass the same scripted member instance twice (same id "claude").
    const claudeA = scripted("claude", "A");
    const claudeB = scripted("claude", "A"); // duplicate id
    const codex = scripted("codex", "A");
    const gemini = scripted("gemini", "A"); // 3rd unique member so ranking runs (>=3)

    const events = await collect(
      runCouncil({
        question: "Q",
        members: [claudeA, claudeB, codex, gemini],
        rounds: 0,
        chairman: { mode: "voted" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );

    const done = events.find((e) => e.type === "done") as any;
    // answers should have only one "claude" key
    expect(Object.keys(done.transcript.answers)).toContain("claude");
    expect(Object.keys(done.transcript.answers).filter((k) => k === "claude").length).toBe(1);
    // leaderboard should have no duplicate entries for "claude"
    const claudeEntries = done.transcript.leaderboard.filter((e: any) => e.memberId === "claude");
    expect(claudeEntries.length).toBe(1);
  });

  // Fix C: all members fail Stage 1 → transcript.error is set
  it("all members fail Stage 1: verdict is null and error is set", async () => {
    const fail = (id: string) =>
      mockMember({ id, respond: () => { throw new MemberError(id, "exit", "x"); } });

    const events = await collect(
      runCouncil({
        question: "Q",
        members: [fail("alpha"), fail("beta"), fail("gamma")],
        rounds: 0,
        chairman: { mode: "fixed", id: "alpha" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );

    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.verdict).toBeNull();
    expect(done.transcript.error).toBeTruthy();
    expect(done.transcript.error).toBe("no usable answers from any member");
  });

  // Fix I: rounds: 100 should be clamped to MAX_ROUNDS debate rounds
  it("rounds: 100 runs at most MAX_ROUNDS debate rounds", async () => {
    const events = await collect(
      runCouncil({
        question: "Q",
        members,
        rounds: 100,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );

    const debateRoundEvents = events.filter((e) => e.type === "debate_round");
    expect(debateRoundEvents.length).toBeLessThanOrEqual(MAX_ROUNDS);
    expect(debateRoundEvents.length).toBe(MAX_ROUNDS);
  });

  it("mode + artifact: answer prompt carries framing + artifact; critique rank sees it too", async () => {
    const seen: Record<string, string[]> = {};
    const probe = (id: string) =>
      mockMember({
        id,
        respond: (prompt) => {
          (seen[id] ??= []).push(prompt);
          if (prompt.includes("council chairman") || prompt.includes("chairman")) return `VERDICT ${id}`;
          if (prompt.includes("Rank") || prompt.includes("ranking")) {
            // Build a valid ranking from whatever labels appear.
            const labels = [...prompt.matchAll(/### Response ([A-Z])/g)].map((m) => m[1]);
            return '```json\n{"ranking":' + JSON.stringify(labels) + ',"critiques":{}}\n```';
          }
          return `answer-${id}`;
        },
      });
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({
      question: "",
      mode: "critique",
      artifact: "SECRET-ARTIFACT-TEXT",
      members: [probe("claude"), probe("codex"), probe("gemini")], // >=3 so ranking runs
      rounds: 0,
      chairman: { mode: "fixed", id: "claude" },
      timeoutMs: 1000,
      shuffle: (x) => x,
    })) {
      events.push(e);
    }
    // answer prompt got the artifact + critique framing
    const answerPrompts = seen["claude"].filter((p) => p.includes("SECRET-ARTIFACT-TEXT"));
    expect(answerPrompts.length).toBeGreaterThan(0);
    expect(answerPrompts[0].toLowerCase()).toMatch(/critique|risk|assumption|flaw|fail/);
    // the rank prompt carries the (clipped) artifact so reviewers can check findings against it
    const rankPrompts = seen["claude"].filter((p) => p.includes("### Response"));
    expect(rankPrompts.length).toBeGreaterThan(0);
    expect(rankPrompts.every((p) => p.includes("SECRET-ARTIFACT-TEXT"))).toBe(true);
    expect(events.find((e) => e.type === "done")).toBeTruthy();
  });

  it("defaults to ask mode and empty question when omitted", async () => {
    const m = (id: string) =>
      mockMember({
        id,
        respond: (prompt) => {
          if (prompt.includes("chairman")) return `V-${id}`;
          if (prompt.includes("ranking") || prompt.includes("Rank")) {
            const labels = [...prompt.matchAll(/### Response ([A-Z])/g)].map((x) => x[1]);
            return '```json\n{"ranking":' + JSON.stringify(labels) + ',"critiques":{}}\n```';
          }
          return `a-${id}`;
        },
      });
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({
      members: [m("claude"), m("codex")],
      rounds: 0,
      chairman: { mode: "fixed", id: "claude" },
      timeoutMs: 1000,
      shuffle: (x) => x,
    } as any)) {
      events.push(e);
    }
    expect((events.find((e) => e.type === "done") as any).transcript.verdict).toContain("V-");
  });

  it("critique mode: chairman gets peer critiques + note, and emits parsed sections", async () => {
    const seen: string[] = [];
    const member = (id: string) =>
      mockMember({
        id,
        respond: (prompt) => {
          if (prompt.includes("## Verdict")) {
            seen.push(prompt);
            return "## Verdict\nDo X.\n\n## Points of contention\nThey split on Y.\n\n## Dissent\nOne preferred Z.";
          }
          if (prompt.includes("ranking") || prompt.includes("Rank")) {
            const labels = [...prompt.matchAll(/### Response ([A-Z])/g)].map((m) => m[1]);
            const critiques: Record<string, string> = {};
            for (const l of labels) critiques[l] = `crit-${l}`;
            return "```json\n" + JSON.stringify({ ranking: labels, critiques }) + "\n```";
          }
          return `neutral-answer`;
        },
      });
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({
      question: "",
      mode: "critique",
      artifact: "PLAN",
      members: [member("claude"), member("codex"), member("gemini")],
      rounds: 0,
      chairman: { mode: "fixed", id: "claude" },
      timeoutMs: 1000,
      shuffle: (x) => x,
    })) {
      events.push(e);
    }
    expect(seen[0]).toContain("PEER CRITIQUES (of each answer):");
    expect(seen[0]).toMatch(/DISAGREEMENT: (high|low) — (the council|a majority|first-place|no rankings)/);
    for (const id of ["claude", "codex", "gemini"]) expect(seen[0]).not.toContain(id);
    const verdict = events.find((e) => e.type === "chairman_verdict") as any;
    expect(verdict.sections.verdict).toBe("Do X.");
    expect(verdict.sections.contention).toBe("They split on Y.");
    expect(verdict.sections.dissent).toBe("One preferred Z.");
    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.verdictSections).toEqual({ contention: "They split on Y.", dissent: "One preferred Z." });
  });

  it("self-exclusion: no reviewer ranks its own answer", async () => {
    const seenRankPrompts: Record<string, string[]> = {};
    const probe = (id: string) =>
      mockMember({
        id,
        respond: (prompt) => {
          if (prompt.includes("chairman")) return `V-${id}`;
          if (prompt.includes("Rank") || prompt.includes("ranking")) {
            (seenRankPrompts[id] ??= []).push(prompt);
            const labels = [...prompt.matchAll(/### Response ([A-Z])/g)].map((m) => m[1]);
            return "```json\n" + JSON.stringify({ ranking: labels, critiques: {} }) + "\n```";
          }
          return `answer-of-${id}`;
        },
      });
    await collect(
      runCouncil({
        question: "Q",
        members: [probe("claude"), probe("codex"), probe("gemini")],
        rounds: 0,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );
    // Every reviewer must be self-excluded, not just claude (guards against a
    // hardcoded-id regression in the exclusion loop).
    for (const id of ["claude", "codex", "gemini"]) {
      const prompt = seenRankPrompts[id][0];
      expect(prompt).not.toContain(`answer-of-${id}`);
      expect([...prompt.matchAll(/### Response [A-Z]/g)].length).toBe(2);
    }
  });

  it("skips ranking entirely with fewer than 3 ok members", async () => {
    const events = await collect(
      runCouncil({
        question: "Q",
        members: [scripted("claude", "A"), scripted("codex", "A")],
        rounds: 0,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x,
      }),
    );
    expect(events.some((e) => e.type === "rankings")).toBe(false);
    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.leaderboard).toEqual([]);
    expect(done.transcript.verdict).toContain("VERDICT"); // still synthesized
  });

  it("uses a caller-supplied runId when provided", async () => {
    const events = await collect(
      runCouncil({
        question: "Q",
        members,
        rounds: 0,
        chairman: { mode: "fixed", id: "claude" },
        timeoutMs: 1000,
        shuffle: (x) => x,
        runId: "2026-06-17T00-00-00-000Z-abcd1234",
      }),
    );
    const start = events.find((e) => e.type === "run_start") as any;
    expect(start.runId).toBe("2026-06-17T00-00-00-000Z-abcd1234");
    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.runId).toBe("2026-06-17T00-00-00-000Z-abcd1234");
  });

  it("ask mode: chairman_verdict has only verdict; transcript.verdictSections unset", async () => {
    const member = (id: string) =>
      mockMember({
        id,
        respond: (prompt) => {
          if (prompt.includes("chairman")) return "Paris.";
          if (prompt.includes("ranking") || prompt.includes("Rank")) {
            const labels = [...prompt.matchAll(/### Response ([A-Z])/g)].map((m) => m[1]);
            return "```json\n" + JSON.stringify({ ranking: labels, critiques: {} }) + "\n```";
          }
          return `a-${id}`;
        },
      });
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({
      question: "Capital of France?",
      members: [member("claude"), member("codex")],
      rounds: 0,
      chairman: { mode: "fixed", id: "claude" },
      timeoutMs: 1000,
      shuffle: (x) => x,
    })) {
      events.push(e);
    }
    const verdict = events.find((e) => e.type === "chairman_verdict") as any;
    expect(verdict.sections.verdict).toBe("Paris.");
    expect(verdict.sections.contention).toBeUndefined();
    const done = events.find((e) => e.type === "done") as any;
    expect(done.transcript.verdictSections).toBeUndefined();
  });

  describe("lifecycle events (answer/debate)", () => {
    it("emits member_start before each member's terminal, and members[] on stage_start", async () => {
      const members = [
        mockMember({ id: "claude", respond: () => "A" }),
        mockMember({ id: "codex", respond: () => "B" }),
        mockMember({ id: "gemini", respond: () => "C" }),
      ];
      const events = await collect(
        runCouncil({ question: "q", members, rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000 }),
      );

      const answerStart = events.find((e) => e.type === "stage_start" && e.stage === "answer") as any;
      expect(answerStart.members.sort()).toEqual(["claude", "codex", "gemini"]);

      for (const id of ["claude", "codex", "gemini"]) {
        const startIdx = events.findIndex((e) => e.type === "member_start" && e.stage === "answer" && e.memberId === id);
        const ansIdx = events.findIndex((e) => e.type === "member_answer" && e.stage === "answer" && e.memberId === id);
        expect(startIdx).toBeGreaterThanOrEqual(0);
        expect(ansIdx).toBeGreaterThan(startIdx);
      }
    });

    it("cancel-while-queued: a member never started emits member_error{cancelled} and NO member_start", async () => {
      const ac = new AbortController();
      ac.abort(); // pre-aborted: the answer stage runs but every member is cancelled at its gate
      const members = [
        mockMember({ id: "claude", respond: () => "A" }),
        mockMember({ id: "codex", respond: () => "B" }),
      ];
      const events = await collect(
        runCouncil({ question: "q", members, rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, signal: ac.signal }),
      );
      expect(events.some((e) => e.type === "member_start")).toBe(false);
      const errs = events.filter((e) => e.type === "member_error" && e.stage === "answer") as any[];
      expect(errs.map((e) => e.memberId).sort()).toEqual(["claude", "codex"]);
      expect(errs.every((e) => e.kind === "cancelled")).toBe(true);
    });
  });

  describe("rank lifecycle", () => {
    it("rank success emits member_start then member_answer{stage:rank}", async () => {
      const members = [scripted("claude", "A"), scripted("codex", "A"), scripted("gemini", "A")];
      const events = await collect(
        runCouncil({ question: "q", members, rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, shuffle: (x) => x }),
      );
      const rankStart = events.find((e) => e.type === "stage_start" && e.stage === "rank") as any;
      expect(Array.isArray(rankStart.members)).toBe(true);

      for (const id of ["claude", "codex", "gemini"]) {
        const s = events.findIndex((e) => e.type === "member_start" && e.stage === "rank" && e.memberId === id);
        const a = events.findIndex((e) => e.type === "member_answer" && e.stage === "rank" && e.memberId === id);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(a).toBeGreaterThan(s);
      }
    });

    it("a rank failure is emitted inline, before the next reviewer starts", async () => {
      // gemini answers fine but cannot rank (its rank prompt response throws).
      let geminiCall = 0;
      const gemini = {
        id: "gemini", name: "gemini",
        async *ask(prompt: string, _s: AbortSignal) {
          geminiCall++;
          if (prompt.toLowerCase().includes("rank")) throw new MemberError("gemini", "exit", "no rank");
          yield "C";
        },
      };
      const members = [
        mockMember({ id: "claude", respond: () => "A" }),
        mockMember({ id: "codex", respond: () => "B" }),
        gemini as any,
      ];
      const events = await collect(
        runCouncil({ question: "q", members, rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000 }),
      );
      const rankEvents = events.filter((e) => (e.type === "member_start" || e.type === "member_error") && (e as any).stage === "rank");
      const errIdx = rankEvents.findIndex((e) => e.type === "member_error" && (e as any).memberId === "gemini");
      expect(errIdx).toBeGreaterThanOrEqual(0);
      // The gemini rank error is terminal for gemini; it appears in the inline rank stream.
      expect((rankEvents[errIdx] as any).kind).toBe("exit");
      expect(geminiCall).toBeGreaterThan(1); // answered + at least one rank attempt
    });

    it("a post-debate re-rank emits its own rank stage_start (two total)", async () => {
      const members = [scripted("claude", "A"), scripted("codex", "A"), scripted("gemini", "A")];
      const events = await collect(
        runCouncil({ question: "q", members, rounds: 1, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, shuffle: (x) => x }),
      );
      const rankStarts = events.filter((e) => e.type === "stage_start" && e.stage === "rank");
      expect(rankStarts.length).toBe(2);
    });
  });

  describe("chairman lifecycle", () => {
    it("emits member_start{stage:chairman} before the verdict", async () => {
      const members = [
        scripted("claude", "A"),
        scripted("codex", "A"),
        scripted("gemini", "A"),
      ];
      const events = await collect(
        runCouncil({ question: "q", members, rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, shuffle: (x) => x }),
      );
      const startIdx = events.findIndex((e) => e.type === "member_start" && e.stage === "chairman" && e.memberId === "claude");
      const verdictIdx = events.findIndex((e) => e.type === "chairman_verdict");
      expect(startIdx).toBeGreaterThanOrEqual(0);
      expect(verdictIdx).toBeGreaterThan(startIdx);
    });

    it("streams the chairman verdict as chunks before the final verdict", async () => {
      const members = [scripted("claude", "A"), scripted("codex", "A"), scripted("gemini", "A")];
      const events = await collect(
        runCouncil({
          question: "Q",
          members,
          rounds: 0,
          chairman: { mode: "fixed", id: "claude" },
          timeoutMs: 1000,
          shuffle: (x) => x,
        }),
      );
      const verdictIdx = events.findIndex((e) => e.type === "chairman_verdict");
      const chairChunks = events
        .map((e, i) => ({ e, i }))
        .filter(({ e }) => e.type === "member_chunk" && e.stage === "chairman");
      expect(chairChunks.length).toBeGreaterThan(0);
      // every chairman chunk precedes the final verdict event
      expect(chairChunks[chairChunks.length - 1].i).toBeLessThan(verdictIdx);
    });
  });

  it("emits the resolved timeout windows on every member_start", async () => {
    const events = await collect(
      runCouncil({
        members: [mockMember({ id: "a", respond: () => "A" }), mockMember({ id: "b", respond: () => "B" })],
        rounds: 0,
        chairman: { mode: "fixed", id: "a" },
        timeoutMs: 99,
        shuffle: (x) => x,
      }),
    );
    const starts = events.filter(
      (e): e is Extract<CouncilEvent, { type: "member_start" }> => e.type === "member_start",
    );
    expect(starts.length).toBeGreaterThan(0); // answer stage (a, b) + chairman
    for (const s of starts) {
      expect(s.hardCeilingMs).toBe(99);
      expect(s.firstOutputGraceMs).toBe(MEMBER_FIRST_OUTPUT_GRACE_MS);
      expect(s.idleMs).toBe(MEMBER_IDLE_TIMEOUT_MS);
    }
  });
});

describe("runCouncil findings (git-diff review)", () => {
  const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " keep", "+const risky = eval(x);", " end", ""].join("\n");
  const SECTIONS = "## Verdict\nv\n\n## Points of contention\nc\n\n## Dissent\nNone.";
  const block = (items: unknown[]) => "```json\n" + JSON.stringify({ findings: items }) + "\n```";
  const good = { path: "src/a.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "eval(x)", impact: "RCE" };

  function run(reply: string, extra: Partial<Parameters<typeof runCouncil>[0]> = {}) {
    const prompts: string[] = [];
    let chairCalls = 0;
    const mk = (id: string) =>
      mockMember({
        id,
        respond: (prompt) => {
          if (prompt.includes("chairman")) { prompts.push(prompt); chairCalls++; return reply; }
          return `ans-${id}`;
        },
      });
    const events = collect(
      runCouncil({
        question: "Q", mode: "review", artifact: PATCH, artifactKind: "git-diff",
        members: [mk("claude"), mk("codex")], rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 5000, ...extra,
      }),
    );
    return { events, prompts, calls: () => chairCalls };
  }
  const done = (evs: CouncilEvent[]) => (evs.find((e) => e.type === "done") as Extract<CouncilEvent, { type: "done" }>).transcript;

  it("extracts, validates and strips the findings block", async () => {
    const reply = `${SECTIONS}\n\n${block([good])}`;
    const evs = await run(reply).events;
    const t = done(evs);
    expect(t.findings!.items).toHaveLength(1);
    expect(t.findings!.items[0].line).toBe(2);
    expect(t.verdict).not.toContain('"findings"');
    expect(t.verdict).not.toContain("```json");
    expect(t.verdictSections?.dissent).not.toContain("{");
    expect(t.chairmanRaw).toBe(reply);
    const ev = evs.find((e) => e.type === "chairman_verdict") as Extract<CouncilEvent, { type: "chairman_verdict" }>;
    expect(ev.findings).toEqual(t.findings);
    expect(ev.text).toBe(t.verdict);
  });
  it("sections only: raw verdict, parseError, one chair call", async () => {
    const r = run(SECTIONS);
    const t = done(await r.events);
    expect(t.verdict).toBe(SECTIONS);
    expect(t.findings!.parseError).toBeDefined();
    expect(t.findings!.items).toEqual([]);
    expect(r.calls()).toBe(1);
  });
  it("empty findings list", async () => {
    const t = done(await run(`${SECTIONS}\n\n${block([])}`).events);
    expect(t.findings).toEqual({ items: [], dropped: [] });
  });
  it("drops ungrounded findings", async () => {
    const t = done(await run(`${SECTIONS}\n\n${block([{ ...good, line: 50 }])}`).events);
    expect(t.findings!.items).toEqual([]);
    expect(t.findings!.dropped[0].reason).toBe("line not in diff");
  });
  it("a findings-only reply is no verdict, with no fallback chair call", async () => {
    const r = run(block([good]));
    const t = done(await r.events);
    expect(t.verdict).toBeNull();
    expect(t.error).toMatch(/only a findings block/);
    expect(r.calls()).toBe(1);
  });
  it("does not request findings in ask mode or without a kind", async () => {
    for (const extra of [{ mode: "ask" as const }, { artifactKind: undefined }]) {
      const r = run("plain verdict", extra);
      const t = done(await r.events);
      expect(r.prompts[0]).not.toContain('"findings"');
      expect("findings" in t).toBe(false);
      expect("chairmanRaw" in t).toBe(false);
    }
  });
});

describe("runCouncil findings result status", () => {
  const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " keep", "+const risky = eval(x);", " end", ""].join("\n");
  const SECTIONS = "## Verdict\nv\n\n## Points of contention\nc\n\n## Dissent\nNone.";
  const block = (items: unknown[]) => "```json\n" + JSON.stringify({ findings: items }) + "\n```";
  const good = { path: "src/a.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "eval(x)", impact: "RCE" };
  const bad = { ...good, line: 50 };

  async function run(reply: string | (() => string), extra: Record<string, unknown> = {}) {
    let calls = 0;
    const mk = (id: string) => mockMember({ id, respond: (prompt) => { calls++; return prompt.includes("chairman") ? (typeof reply === "string" ? reply : reply()) : `ans-${id}`; } });
    const evs = await collect(runCouncil({
      question: "Q", mode: "review", artifact: PATCH, artifactKind: "git-diff", quick: true,
      members: [mk("claude"), mk("codex")], rounds: 0, chairman: { mode: "fixed", id: "claude" }, timeoutMs: 5000, ...extra,
    } as any));
    return { t: (evs.find((e) => e.type === "done") as any).transcript, calls };
  }

  it("classifies empty, retained, partial and all-rejected replies", async () => {
    expect((await run(`${SECTIONS}\n\n${block([])}`)).t.findingsResultStatus).toBe("empty");
    expect((await run(`${SECTIONS}\n\n${block([good])}`)).t.findingsResultStatus).toBe("retained");
    const mixed = (await run(`${SECTIONS}\n\n${block([good, bad])}`)).t;
    expect(mixed.findingsResultStatus).toBe("partially_rejected");
    expect(mixed.findings.items).toHaveLength(1);
    expect(mixed.findings.dropped).toHaveLength(1);
    expect((await run(`${SECTIONS}\n\n${block([bad])}`)).t.findingsResultStatus).toBe("all_rejected");
  });
  it("missing or malformed block is unavailable", async () => {
    const missing = (await run(SECTIONS)).t;
    expect(missing.findingsResultStatus).toBe("unavailable");
    expect(missing.findings.parseError).toBe("no findings block");
    expect((await run(`${SECTIONS}\n\n\`\`\`json\n{not json\n\`\`\``)).t.findingsResultStatus).toBe("unavailable");
  });
  it("a findings-only reply is unavailable with no extra chair call", async () => {
    const r = await run(block([good]));
    expect(r.t.verdict).toBeNull();
    expect(r.t.findingsResultStatus).toBe("unavailable");
    expect(r.calls).toBe(3);
  });
  it("a failed chair is unavailable with no findings", async () => {
    const r = await run(() => { throw new MemberError("claude", "exit", "boom"); });
    expect(r.t.findingsResultStatus).toBe("unavailable");
    expect("findings" in r.t).toBe(false);
  });
  it("no key without the git-diff kind or in ask mode", async () => {
    expect("findingsResultStatus" in (await run("v", { artifactKind: undefined })).t).toBe(false);
    expect("findingsResultStatus" in (await run("v", { mode: "ask" })).t).toBe(false);
  });
});

describe("abort during chairman synthesis", () => {
  it("stops chair fallback once the run is aborted", async () => {
    const ctrl = new AbortController();
    let chairCalls = 0;
    const mk = (id: string): CouncilMember => {
      const base = scripted(id, "A");
      return {
        ...base,
        async *ask(p, s, o) {
          if (p.includes("council chairman")) {
            chairCalls++;
            ctrl.abort();
            throw new MemberError(id, "exit", "dying");
          }
          yield* base.ask(p, s, o);
        },
      };
    };
    const events = await collect(runCouncil({
      question: "Q", members: [mk("claude"), mk("codex"), mk("gemini")], rounds: 0,
      chairman: { mode: "fixed", id: "claude" }, timeoutMs: 1000, shuffle: (x) => x, signal: ctrl.signal,
    }));
    const t = (events.find((e) => e.type === "done") as any).transcript;
    expect(chairCalls).toBe(1);
    expect(t.error).toBe("council cancelled");
    expect(t.errors.filter((e: any) => e.stage === "chairman")).toHaveLength(1);
  });
});
