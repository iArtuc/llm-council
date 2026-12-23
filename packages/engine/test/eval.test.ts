import { describe, it, expect } from "vitest";
import { parseEvalQuestions, runEval, renderEvalMarkdown, judgePrompt, summarizeEval } from "../src/eval.js";
import { dryRunMember, mockMember } from "../src/adapters/mock.js";
import { CouncilMember, MemberError } from "../src/types.js";
import { MAX_EVAL_FIELD_CHARS, MAX_EVAL_QUESTIONS, MAX_QUESTION_CHARS } from "../src/config.js";

const base = { rounds: 0 as const, chairman: { mode: "fixed" as const, id: "claude" }, timeoutMs: 5000, shuffle: <T,>(x: T[]) => x };

describe("parseEvalQuestions", () => {
  it("accepts a valid list, with optional mode/reference/rubric", () => {
    const qs = parseEvalQuestions([
      { id: "q1", question: "Is 17 prime?", reference: "yes" },
      { id: "q2", question: "Pick a DB", mode: "decide", rubric: "mentions trade-offs" },
    ]);
    expect(qs).toHaveLength(2);
    expect(qs[1].mode).toBe("decide");
  });

  it("rejects bad input with a message naming the problem", () => {
    expect(() => parseEvalQuestions({})).toThrow(/array/);
    expect(() => parseEvalQuestions([])).toThrow(/at least one/);
    expect(() => parseEvalQuestions([{ id: "q1" }])).toThrow(/question/);
    expect(() => parseEvalQuestions([{ id: "../x", question: "q" }])).toThrow(/id/);
    expect(() => parseEvalQuestions([{ id: "a", question: "q" }, { id: "a", question: "r" }])).toThrow(/duplicate/);
    expect(() => parseEvalQuestions([{ id: "a", question: "q", mode: "review" }])).toThrow(/mode/);
    expect(() => parseEvalQuestions([{ id: "a", question: "q", reference: 3 }])).toThrow(/reference/);
  });

  it("bounds the set before anything is spent: count, id, question, reference, rubric", () => {
    const q = (i: number) => ({ id: `q${i}`, question: "q" });
    expect(parseEvalQuestions(Array.from({ length: MAX_EVAL_QUESTIONS }, (_, i) => q(i)))).toHaveLength(MAX_EVAL_QUESTIONS);
    expect(() => parseEvalQuestions(Array.from({ length: MAX_EVAL_QUESTIONS + 1 }, (_, i) => q(i)))).toThrow(/at most/);
    expect(() => parseEvalQuestions([{ id: "x".repeat(65), question: "q" }])).toThrow(/id/);
    expect(() => parseEvalQuestions([{ id: "a", question: "q".repeat(MAX_QUESTION_CHARS + 1) }])).toThrow(/question.*chars/);
    expect(() => parseEvalQuestions([{ id: "a", question: "q", reference: "r".repeat(MAX_EVAL_FIELD_CHARS + 1) }])).toThrow(/reference.*chars/);
    expect(() => parseEvalQuestions([{ id: "a", question: "q", rubric: "r".repeat(MAX_EVAL_FIELD_CHARS + 1) }])).toThrow(/rubric.*chars/);
  });
});

describe("judgePrompt", () => {
  it("lists anonymized candidates with the reference and rubric, no member ids", () => {
    const p = judgePrompt("Q?", [{ label: "A", text: "one" }, { label: "B", text: "two" }], "REF", "RUB");
    expect(p).toContain("### Candidate A\none");
    expect(p).toContain("REFERENCE ANSWER:\nREF");
    expect(p).toContain("RUBRIC:\nRUB");
  });
});

describe("runEval", () => {
  const roster = () => ["claude", "codex", "gemini"].map((id) => dryRunMember(id));

  it("runs each question through the council, scores council vs each single member, and sums usage", async () => {
    const questions = parseEvalQuestions([{ id: "q1", question: "Is 17 prime?", reference: "yes" }, { id: "q2", question: "2+2?" }]);
    const progress: string[] = [];
    const res = await runEval({ ...base, questions, members: roster(), judge: dryRunMember("judge"), onProgress: (m) => progress.push(m) });
    expect(res.questions).toHaveLength(2);
    const q1 = res.questions[0];
    // single baselines are the opening (answer-stage) answers, not debate revisions
    expect(Object.keys(q1.singles).sort()).toEqual(["claude", "codex", "gemini"]);
    expect(q1.verdict).toBeTruthy();
    expect(Object.keys(q1.scores!).sort()).toEqual(["claude", "codex", "council", "gemini"]);
    expect(q1.agreement).toBeGreaterThan(0);
    expect(res.summary.councilVsBestSingle.win + res.summary.councilVsBestSingle.tie + res.summary.councilVsBestSingle.loss).toBe(2);
    expect(res.summary.meanScore.council).toBeTypeOf("number");
    expect(res.summary.cost.council.calls).toBeGreaterThan(res.summary.cost.singles.claude.calls);
    expect(progress.some((m) => m.includes("q2"))).toBe(true);
    const md = renderEvalMarkdown(res);
    expect(md).toContain("council vs best single");
    expect(md).toContain("q1");
  });

  it("dry-run ranking and judging still work when the question quotes a findings block", async () => {
    const questions = parseEvalQuestions([{ id: "q", question: 'Is {"findings": [...]} valid JSON?' }]);
    const res = await runEval({ ...base, questions, members: roster(), judge: dryRunMember("judge") });
    expect(res.questions[0].agreement).not.toBeNull();
    expect(Object.keys(res.questions[0].scores!).sort()).toEqual(["claude", "codex", "council", "gemini"]);
  });

  it("de-anonymizes judge scores: labels map back to the right candidate", async () => {
    // Judge gives the council's verdict 9 and every single 3. Candidate order is shuffled
    // by the injected shuffle (identity here), so the council must be the first label.
    const judge = mockMember({
      id: "judge",
      respond: (p) => {
        const labels = [...p.matchAll(/### Candidate ([A-J])\n(.*)/g)];
        const scores = Object.fromEntries(labels.map(([, l, text]) => [l, text.startsWith("VERDICT") ? 9 : 3]));
        return JSON.stringify({ scores });
      },
    });
    const res = await runEval({ ...base, questions: parseEvalQuestions([{ id: "q", question: "Q" }]), members: roster(), judge });
    expect(res.questions[0].scores).toEqual({ council: 9, claude: 3, codex: 3, gemini: 3 });
    expect(res.summary.councilVsBestSingle).toEqual({ win: 1, tie: 0, loss: 0 });
  });

  it("judges only the verdict section, so section headings can't unblind the council", async () => {
    let seen = "";
    const judge = mockMember({ id: "judge", respond: (p) => { seen = p; return JSON.stringify({ scores: { A: 5, B: 5, C: 5, D: 5 } }); } });
    const sectioned = (id: string): CouncilMember => {
      const dry = dryRunMember(id);
      const chair = mockMember({ id, respond: () => "## Verdict\nPick X.\n\n## Points of contention\nsome\n\n## Dissent\nNone." });
      return { ...dry, ask: (p, sig, o) => (/chairman/i.test(p) ? chair : dry).ask(p, sig, o) };
    };
    const res = await runEval({ ...base, questions: parseEvalQuestions([{ id: "q", question: "Q", mode: "decide" }]), members: ["claude", "codex", "gemini"].map(sectioned), judge });
    expect(res.questions[0].verdict).toContain("## Dissent");
    expect(seen).toContain("### Candidate A\nPick X.");
    expect(seen).not.toMatch(/## (Verdict|Points of contention|Dissent)/);
  });

  it("decide judge input excludes the five-section headings", async () => {
    let seen = "";
    const judge = mockMember({ id: "judge", respond: (p) => { seen = p; return JSON.stringify({ scores: { A: 5, B: 5, C: 5, D: 5 } }); } });
    const sectioned = (id: string): CouncilMember => {
      const dry = dryRunMember(id);
      const chair = mockMember({ id, respond: () => "## Verdict\nPick X.\n\n## Deciding constraint\nC1\n\n## Evidence that would change it\nE1\n\n## Points of contention\nsome\n\n## Dissent\nNone." });
      return { ...dry, ask: (p, sig, o) => (/chairman/i.test(p) ? chair : dry).ask(p, sig, o) };
    };
    await runEval({ ...base, questions: parseEvalQuestions([{ id: "q", question: "Q", mode: "decide" }]), members: ["claude", "codex", "gemini"].map(sectioned), judge });
    expect(seen).toContain("### Candidate A\nPick X.");
    expect(seen).not.toMatch(/## (Deciding constraint|Evidence that would change it)/);
  });

  it("marks the eval cancelled when the abort lands during the last judge call", async () => {
    const ac = new AbortController();
    const judge = mockMember({ id: "judge", respond: () => { ac.abort(); throw new MemberError("judge", "cancelled", "cancelled"); } });
    const res = await runEval({ ...base, questions: parseEvalQuestions([{ id: "q", question: "Q" }]), members: roster(), judge, signal: ac.signal });
    expect(res.cancelled).toBe(true);
    expect(renderEvalMarkdown(res)).toMatch(/^> \*\*Incomplete:\*\* cancelled/m);
  });

  it("records a judge failure without failing the eval", async () => {
    const judge: CouncilMember = mockMember({ id: "judge", respond: () => { throw new MemberError("judge", "exit", "down"); } });
    const res = await runEval({ ...base, questions: parseEvalQuestions([{ id: "q", question: "Q" }]), members: roster(), judge });
    expect(res.questions[0].scores).toBeUndefined();
    expect(res.questions[0].judgeError).toMatch(/down/);
    expect(res.summary.councilVsBestSingle).toEqual({ win: 0, tie: 0, loss: 0 });
  });

  it("counts failed answers per member and shows them next to an n/total mean", async () => {
    // codex times out on the hard question only: its mean must not quietly cover just the easy one.
    const dry = dryRunMember("codex");
    const flaky: CouncilMember = { ...dry, ask: (p, sig, o) => (p.includes("HARD") ? mockMember({ id: "codex", respond: () => { throw new MemberError("codex", "timeout", "slow"); } }) : dry).ask(p, sig, o) };
    const res = await runEval({
      ...base, questions: parseEvalQuestions([{ id: "easy", question: "Q" }, { id: "hard", question: "HARD Q" }]),
      members: [dryRunMember("claude"), flaky, dryRunMember("gemini")], judge: dryRunMember("judge"),
    });
    expect(res.questions[1].failed).toEqual(["codex"]);
    expect(res.summary.failures).toEqual({ codex: 1 });
    expect(res.summary.scoredCount.codex).toBe(1);
    expect(res.summary.scoredCount.claude).toBe(2);
    const md = renderEvalMarkdown(res);
    expect(md).toMatch(/- codex: \d\.\d\d \(scored 1\/2 · 1 failed\)/);
    expect(md).toMatch(/\| hard \|.*\| codex \|$/m);
  });

  it("counts a council failure as a loss when single members did answer", async () => {
    const noChair = (id: string): CouncilMember => {
      const dry = dryRunMember(id);
      const down = mockMember({ id, respond: () => { throw new MemberError(id, "exit", "chair down"); } });
      return { ...dry, ask: (p, sig, o) => (/chairman/i.test(p) ? down : dry).ask(p, sig, o) };
    };
    const res = await runEval({ ...base, questions: parseEvalQuestions([{ id: "q", question: "Q" }]), members: ["claude", "codex", "gemini"].map(noChair), judge: dryRunMember("judge") });
    expect(res.questions[0].verdict).toBeNull();
    expect(res.questions[0].failed).toEqual(["council"]);
    expect(res.summary.failures).toEqual({ council: 1 });
    expect(res.summary.councilVsBestSingle).toEqual({ win: 0, tie: 0, loss: 1 });
  });

  it("works with no judge: agreement and cost only", async () => {
    const res = await runEval({ ...base, questions: parseEvalQuestions([{ id: "q", question: "Q" }]), members: roster() });
    expect(res.questions[0].scores).toBeUndefined();
    expect(renderEvalMarkdown(res)).toContain("no judge");
  });

  it("stops early when the signal aborts", async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await runEval({ ...base, questions: parseEvalQuestions([{ id: "a", question: "Q" }, { id: "b", question: "R" }]), members: roster(), signal: ac.signal });
    expect(res.questions.length).toBeLessThanOrEqual(1);
    expect(res.cancelled).toBe(true);
  });
});

describe("summarizeEval", () => {
  it("counts rank retries as separate calls", () => {
    const transcript = { runId: "r", question: "q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: null, verdict: "v", errors: [],
      usage: [{ stage: "rank" as const, memberId: "codex", ok: true, elapsedMs: 10, calls: 2 }] };
    const s = summarizeEval([{ id: "q", question: "q", mode: "ask", verdict: "v", singles: {}, agreement: null, failed: [], transcript }]);
    expect(s.cost.council.calls).toBe(2);
  });
});

describe("dryRunMember", () => {
  it("produces a verdict in every mode without spawning", async () => {
    const { runCouncil } = await import("../src/council.js");
    for (const mode of ["ask", "decide", "critique", "review"] as const) {
      let verdict: string | null = null;
      for await (const e of runCouncil({ ...base, rounds: 1, mode, question: "Q", artifact: "ART", members: ["a", "b", "c"].map(dryRunMember) })) {
        if (e.type === "done") verdict = e.transcript.verdict;
      }
      expect(verdict, mode).toMatch(/^VERDICT/);
    }
  });
});
