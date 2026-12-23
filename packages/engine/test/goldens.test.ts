import { describe, it, expect } from "vitest";
import { answerPrompt, rankPrompt, chairmanPrompt, debatePrompt, repairRankPrompt } from "../src/prompts.js";
import { buildBallotView } from "../src/anonymize.js";
import { contextFilesNote, MODES, reviewSoloPrompt, soloDiffPrompt } from "../src/modes.js";
import { AnonCouncilView } from "../src/types.js";
import { recheckPrompt } from "../src/recheck.js";

const view = buildBallotView({ claude: "Answer CA", codex: "Answer CO" }, (x) => x);

describe("prompt goldens (ask-mode must stay byte-identical)", () => {
  it("answerPrompt", () => {
    expect(answerPrompt("Q?")).toMatchInlineSnapshot(`
      "Answer the following question as well as you can. Be direct and complete.

      QUESTION:
      Q?"
    `);
  });
  it("rankPrompt (short answers, unchanged by clipping)", () => {
    expect(rankPrompt("Q?", view)).toMatchInlineSnapshot(`
      "You are reviewing anonymized answers to a question. Rank them best-first and critique each.

      QUESTION:
      Q?

      ### Response A
      Answer CA

      ### Response B
      Answer CO

      Respond with ONLY a JSON object, no prose, in a \`\`\`json fence:
      {"ranking": ["A", "B"], "critiques": {"A": "one line", "B": "one line"}}
      "ranking" must list every label exactly once, best first."
    `);
  });
  it("chairmanPrompt (anonymized, short answers)", () => {
    const cview = {
      answers: [{ label: "A", text: "Answer CA" }, { label: "B", text: "Answer CO" }],
      critiquesByLabel: { A: [], B: [] },
      disagreement: "low" as const,
      note: "no rankings were available",
    };
    expect(chairmanPrompt("Q?", cview)).toMatchInlineSnapshot(`
      "You are the council chairman. Synthesize ONE best final answer to the question,
      drawing on the council's answers below (listed best-first by peer ranking).
      Weigh the strength of the arguments themselves, not which source produced them.
      Do not mention the council or the ranking; just give the best answer.

      QUESTION:
      Q?

      #1 (Response A):
      Answer CA

      #2 (Response B):
      Answer CO"
    `);
  });
  it("debatePrompt", () => {
    expect(debatePrompt("Q?", "my ans", [{ label: "Codex", text: "their ans", critique: "weak" }])).toMatchInlineSnapshot(`
      "You are in a council debate. Here is the question, your current answer, and peers' latest answers + critiques.
      QUESTION:
      Q?

      YOUR CURRENT ANSWER:
      my ans

      PEERS:
      ### Codex
      their ans
      Critique: weak

      Respond with ONLY a JSON object in a \`\`\`json fence:
      {"rebuttal": "short", "revised": "your possibly-updated full answer"}"
    `);
  });
  it("repairRankPrompt", () => {
    expect(repairRankPrompt("Q?", view, "bad output", "duplicate label")).toMatchInlineSnapshot(`
      "Your previous ranking response was REJECTED: duplicate label

      Your previous output was:
      bad output

      Return ONLY a single JSON object in a \`\`\`json fence — no prose, no extra keys, no line breaks inside string values.
      It must rank every label exactly once, best first, using ONLY these labels: A, B.
      {"ranking": ["A", "B"], "critiques": {"A": "one line", "B": "one line"}}

      (Reminder of the question being judged: Q?)"
    `);
  });
});

const mview: AnonCouncilView = {
  answers: [{ label: "A", text: "Answer CA" }],
  critiquesByLabel: { A: [] },
  disagreement: "low",
  note: "no rankings were available",
};

describe("review/critique chairman goldens", () => {
  it("review, no kind", () => {
    expect(MODES.review.chairman("Q?", mview, "ART")).toMatchInlineSnapshot(`
      "You are the chairman. Synthesize ONE balanced review of the artifact: strengths, key weaknesses, and the highest-value improvements, drawing on the council's reviews below.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      --- ARTIFACT ---
      ART
      --- END ARTIFACT ---

      STEERING:
      Q?

      COUNCIL RESPONSES (best-first):
      #1 (Response A):
      Answer CA

      DISAGREEMENT: low — no rankings were available

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <your synthesized answer / recommendation>

      ## Points of contention
      <where members genuinely diverged, grounded in the peer critiques above — or "The council was largely in agreement.">

      ## Dissent
      <the single strongest minority view worth preserving — or "None.">"
    `);
  });
  it("critique, no kind", () => {
    expect(MODES.critique.chairman("Q?", mview, "ART")).toMatchInlineSnapshot(`
      "You are the chairman. Synthesize ONE consolidated critique of the artifact from the council's critiques below — the real, serious issues, deduplicated and prioritized.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      --- ARTIFACT ---
      ART
      --- END ARTIFACT ---

      STEERING:
      Q?

      COUNCIL RESPONSES (best-first):
      #1 (Response A):
      Answer CA

      DISAGREEMENT: low — no rankings were available

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <your synthesized answer / recommendation>

      ## Points of contention
      <where members genuinely diverged, grounded in the peer critiques above — or "The council was largely in agreement.">

      ## Dissent
      <the single strongest minority view worth preserving — or "None.">"
    `);
  });
  it("review, git-diff", () => {
    expect(MODES.review.chairman("Q?", mview, "ART", "git-diff")).toMatchInlineSnapshot(`
      "You are the chairman. Synthesize ONE balanced review of the artifact: strengths, key weaknesses, and the highest-value improvements, drawing on the council's reviews below.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      --- ARTIFACT ---
      ART
      --- END ARTIFACT ---

      STEERING:
      Q?

      COUNCIL RESPONSES (best-first):
      #1 (Response A):
      Answer CA

      DISAGREEMENT: low — no rankings were available

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <your synthesized answer / recommendation>

      ## Points of contention
      <where members genuinely diverged, grounded in the peer critiques above — or "The council was largely in agreement.">

      ## Dissent
      <the single strongest minority view worth preserving — or "None.">

      After the ## Dissent section, output ONE \`\`\`json block of the form {"findings": [...]}.
      Each finding has: "path", "line", optional "endLine", "side" ("new" or "old"), "severity" ("blocker" | "major" | "minor" | "nit"), "title", "evidence", "impact", and optional "fix".
      "path" is the path from the diff's "+++ b/" line (the "--- a/" line for a deleted file), exactly as written there, without the a/ or b/ prefix.
      "line" is the new-file line number (side "new") or the old-file line number (side "old"), counted from the hunk headers.
      "evidence" is a verbatim fragment of that diff line, without its +/-/space prefix.
      A finding is a defect this patch introduces or exposes: name the realistic case that breaks. Keep naming, style, documentation, speculative hardening and "add a test" suggestions in the prose, out of the block.
      Cite only lines that appear in the diff. If there are no findings, output {"findings": []}; that is the right result for a sound patch."
    `);
  });
  it("solo diff prompt", () => {
    expect(soloDiffPrompt("review", "Q?", "PATCH")).toBe(reviewSoloPrompt("Q?", "PATCH"));
    const c = soloDiffPrompt("critique", "Q?", "PATCH");
    expect(c.startsWith(MODES.critique.answer("Q?", "PATCH"))).toBe(true);
    expect(c.endsWith(reviewSoloPrompt("Q?", "PATCH").slice(MODES.review.answer("Q?", "PATCH").length))).toBe(true);
    expect(c).toMatchInlineSnapshot(`
      "You are a rigorous reviewer. Adversarially critique the following artifact: surface hidden assumptions, failure modes, gaps, and the most serious real risks. Be specific and concrete.

      --- ARTIFACT ---
      PATCH
      --- END ARTIFACT ---

      ADDITIONAL STEERING:
      Q?

      Write your review as prose, ending with a clear verdict on the patch.

      After your review, output ONE \`\`\`json block of the form {"findings": [...]}.
      Each finding has: "path", "line", optional "endLine", "side" ("new" or "old"), "severity" ("blocker" | "major" | "minor" | "nit"), "title", "evidence", "impact", and optional "fix".
      "path" is the path from the diff's "+++ b/" line (the "--- a/" line for a deleted file), exactly as written there, without the a/ or b/ prefix.
      "line" is the new-file line number (side "new") or the old-file line number (side "old"), counted from the hunk headers.
      "evidence" is a verbatim fragment of that diff line, without its +/-/space prefix.
      A finding is a defect this patch introduces or exposes: name the realistic case that breaks. Keep naming, style, documentation, speculative hardening and "add a test" suggestions in the prose, out of the block.
      Cite only lines that appear in the diff. If there are no findings, output {"findings": []}; that is the right result for a sound patch."
    `);
  });
  it("review solo prompt", () => {
    expect(reviewSoloPrompt("Q?", "PATCH")).toMatchInlineSnapshot(`
      "You are a thoughtful reviewer. Review the following artifact: its strengths, its weaknesses, and concrete, actionable improvements.

      --- ARTIFACT ---
      PATCH
      --- END ARTIFACT ---

      ADDITIONAL STEERING:
      Q?

      Write your review as prose, ending with a clear verdict on the patch.

      After your review, output ONE \`\`\`json block of the form {"findings": [...]}.
      Each finding has: "path", "line", optional "endLine", "side" ("new" or "old"), "severity" ("blocker" | "major" | "minor" | "nit"), "title", "evidence", "impact", and optional "fix".
      "path" is the path from the diff's "+++ b/" line (the "--- a/" line for a deleted file), exactly as written there, without the a/ or b/ prefix.
      "line" is the new-file line number (side "new") or the old-file line number (side "old"), counted from the hunk headers.
      "evidence" is a verbatim fragment of that diff line, without its +/-/space prefix.
      A finding is a defect this patch introduces or exposes: name the realistic case that breaks. Keep naming, style, documentation, speculative hardening and "add a test" suggestions in the prose, out of the block.
      Cite only lines that appear in the diff. If there are no findings, output {"findings": []}; that is the right result for a sound patch."
    `);
  });
  it("review chairman, git-diff, with context files", () => {
    const mixed = "PATCH\n=== SUPPLEMENTAL CONTEXT FILES (working tree, reference only) ===\n=== FILE \"spec.md\" (1 bytes, 1 chars) ===\nx\n";
    expect(MODES.review.chairman("Q?", mview, mixed, "git-diff") + contextFilesNote("review")).toMatchInlineSnapshot(`
      "You are the chairman. Synthesize ONE balanced review of the artifact: strengths, key weaknesses, and the highest-value improvements, drawing on the council's reviews below.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      --- ARTIFACT ---
      PATCH
      === SUPPLEMENTAL CONTEXT FILES (working tree, reference only) ===
      === FILE "spec.md" (1 bytes, 1 chars) ===
      x

      --- END ARTIFACT ---

      STEERING:
      Q?

      COUNCIL RESPONSES (best-first):
      #1 (Response A):
      Answer CA

      DISAGREEMENT: low — no rankings were available

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <your synthesized answer / recommendation>

      ## Points of contention
      <where members genuinely diverged, grounded in the peer critiques above — or "The council was largely in agreement.">

      ## Dissent
      <the single strongest minority view worth preserving — or "None.">

      After the ## Dissent section, output ONE \`\`\`json block of the form {"findings": [...]}.
      Each finding has: "path", "line", optional "endLine", "side" ("new" or "old"), "severity" ("blocker" | "major" | "minor" | "nit"), "title", "evidence", "impact", and optional "fix".
      "path" is the path from the diff's "+++ b/" line (the "--- a/" line for a deleted file), exactly as written there, without the a/ or b/ prefix.
      "line" is the new-file line number (side "new") or the old-file line number (side "old"), counted from the hunk headers.
      "evidence" is a verbatim fragment of that diff line, without its +/-/space prefix.
      A finding is a defect this patch introduces or exposes: name the realistic case that breaks. Keep naming, style, documentation, speculative hardening and "add a test" suggestions in the prose, out of the block.
      Cite only lines that appear in the diff. If there are no findings, output {"findings": []}; that is the right result for a sound patch.

      SUPPLEMENTAL CONTEXT: the artifact is a Git diff followed by supplemental context files (working-tree copies, reference only). Use the context files to interpret the change; cite only lines from the Git diff."
    `);
  });
  it("critique, git-diff", () => {
    expect(MODES.critique.chairman("Q?", mview, "ART", "git-diff")).toMatchInlineSnapshot(`
      "You are the chairman. Synthesize ONE consolidated critique of the artifact from the council's critiques below — the real, serious issues, deduplicated and prioritized.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      --- ARTIFACT ---
      ART
      --- END ARTIFACT ---

      STEERING:
      Q?

      COUNCIL RESPONSES (best-first):
      #1 (Response A):
      Answer CA

      DISAGREEMENT: low — no rankings were available

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <your synthesized answer / recommendation>

      ## Points of contention
      <where members genuinely diverged, grounded in the peer critiques above — or "The council was largely in agreement.">

      ## Dissent
      <the single strongest minority view worth preserving — or "None.">

      After the ## Dissent section, output ONE \`\`\`json block of the form {"findings": [...]}.
      Each finding has: "path", "line", optional "endLine", "side" ("new" or "old"), "severity" ("blocker" | "major" | "minor" | "nit"), "title", "evidence", "impact", and optional "fix".
      "path" is the path from the diff's "+++ b/" line (the "--- a/" line for a deleted file), exactly as written there, without the a/ or b/ prefix.
      "line" is the new-file line number (side "new") or the old-file line number (side "old"), counted from the hunk headers.
      "evidence" is a verbatim fragment of that diff line, without its +/-/space prefix.
      A finding is a defect this patch introduces or exposes: name the realistic case that breaks. Keep naming, style, documentation, speculative hardening and "add a test" suggestions in the prose, out of the block.
      Cite only lines that appear in the diff. If there are no findings, output {"findings": []}; that is the right result for a sound patch."
    `);
  });
  it("ask chairman, quick", () => {
    const cview = {
      answers: [{ label: "A", text: "Answer CA" }, { label: "B", text: "Answer CO" }],
      critiquesByLabel: { A: [], B: [] },
      disagreement: "low" as const,
      note: "no rankings were available",
    };
    expect(MODES.ask.chairman("Q?", cview, undefined, undefined, true)).toMatchInlineSnapshot(`
      "You are the council chairman. Synthesize ONE best final answer to the question,
      drawing on the council's answers below (listed in roster order; there was no peer ranking).
      Weigh the strength of the arguments themselves, not which source produced them.
      Do not mention the council or the ranking; just give the best answer.

      QUESTION:
      Q?

      #1 (Response A):
      Answer CA

      #2 (Response B):
      Answer CO

      NOTE: no peer ranking (quick pass); the responses are listed in roster order, not ranked."
    `);
  });
});

describe("recheck prompt golden", () => {
  it("two pending findings", () => {
    expect(recheckPrompt({
      text: "## Findings to recheck\n\n### Finding #1 — a.ts — major — T\n\n### Finding #3 — b.ts — nit — U",
      chars: 0, settled: [], overCap: false,
      pending: [{ id: 1, path: "a.ts", title: "T" }, { id: 3, path: "b.ts", title: "U" }],
    })).toMatchInlineSnapshot(`
      "You are rechecking earlier code-review findings against the current state of the code.
      For each finding below, decide whether the problem it describes is still present in the current patch.
      Do not look for new issues and do not judge anything that is not listed.

      ## Findings to recheck

      ### Finding #1 — a.ts — major — T

      ### Finding #3 — b.ts — nit — U

      Answer with JSON only, exactly this shape, one result for each of the finding ids 1, 3:
      {"results":[{"id":<finding number>,"status":"resolved"|"still_present"|"cant_tell","reason":"<one short sentence>","line":<line number>,"quote":"<text of that line>"}]}
      - "resolved": the problem is fixed. "still_present": the problem remains. "cant_tell": the patch does not show enough.
      - For resolved and still_present, \`line\` is required: cite one numbered new-side line (a \`+N|\` or \` N|\` line, N is the number) of that finding's current patch that shows your answer, and put that line's text (after the \`|\`) in \`quote\`.
      Cite a numbered new-side line (+N| or N|) from the current region Cn named for that finding. Put its line number in line and its text in quote.
      - Never cite a \`-\` line or a line of another path's patch. Use null for \`line\` and \`quote\` with cant_tell."
    `);
  });
});

describe("unranked fallback chair prompt goldens", () => {
  const cview = {
    answers: [{ label: "A", text: "Answer CA" }, { label: "B", text: "Answer CO" }],
    critiquesByLabel: { A: [], B: [] },
    disagreement: "low" as const,
    note: "no rankings were available",
  };
  it("review chairman, git-diff, no ballots", () => {
    const p = MODES.review.chairman("Q?", mview, "ART", "git-diff", undefined, true);
    expect(p).toContain("COUNCIL RESPONSES (roster order, unranked)");
    expect(p).toContain("grounded in the responses themselves");
    expect(p).toContain('output ONE ```json block of the form {"findings": [...]}');
    expect(p).not.toContain("quick pass");
    expect(p.endsWith("\n\nNOTE: No valid peer ballots were available. Weigh each response on its merits. The responses are listed in roster order, not ranked.")).toBe(true);
    expect(p).toMatchInlineSnapshot(`
      "You are the chairman. Synthesize ONE balanced review of the artifact: strengths, key weaknesses, and the highest-value improvements, drawing on the council's reviews below.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      --- ARTIFACT ---
      ART
      --- END ARTIFACT ---

      STEERING:
      Q?

      COUNCIL RESPONSES (roster order, unranked):
      #1 (Response A):
      Answer CA

      DISAGREEMENT: low — no rankings were available

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <your synthesized answer / recommendation>

      ## Points of contention
      <where members genuinely diverged, grounded in the responses themselves — or "The council was largely in agreement.">

      ## Dissent
      <the single strongest minority view worth preserving — or "None.">

      After the ## Dissent section, output ONE \`\`\`json block of the form {"findings": [...]}.
      Each finding has: "path", "line", optional "endLine", "side" ("new" or "old"), "severity" ("blocker" | "major" | "minor" | "nit"), "title", "evidence", "impact", and optional "fix".
      "path" is the path from the diff's "+++ b/" line (the "--- a/" line for a deleted file), exactly as written there, without the a/ or b/ prefix.
      "line" is the new-file line number (side "new") or the old-file line number (side "old"), counted from the hunk headers.
      "evidence" is a verbatim fragment of that diff line, without its +/-/space prefix.
      A finding is a defect this patch introduces or exposes: name the realistic case that breaks. Keep naming, style, documentation, speculative hardening and "add a test" suggestions in the prose, out of the block.
      Cite only lines that appear in the diff. If there are no findings, output {"findings": []}; that is the right result for a sound patch.

      NOTE: No valid peer ballots were available. Weigh each response on its merits. The responses are listed in roster order, not ranked."
    `);
  });
  it("ask chairman, no ballots", () => {
    const p = MODES.ask.chairman("Q?", cview, undefined, undefined, undefined, true);
    expect(p).toContain("(listed in roster order; there was no peer ranking)");
    expect(p).toContain("No valid peer ballots were available. Weigh each response on its merits.");
    expect(p).not.toContain("quick pass");
    expect(p).toMatchInlineSnapshot(`
      "You are the council chairman. Synthesize ONE best final answer to the question,
      drawing on the council's answers below (listed in roster order; there was no peer ranking).
      Weigh the strength of the arguments themselves, not which source produced them.
      Do not mention the council or the ranking; just give the best answer.

      QUESTION:
      Q?

      #1 (Response A):
      Answer CA

      #2 (Response B):
      Answer CO

      NOTE: No valid peer ballots were available. Weigh each response on its merits. The responses are listed in roster order, not ranked."
    `);
  });
});

describe("decide goldens", () => {
  const dview: AnonCouncilView = {
    answers: [{ label: "A", text: "Answer CA" }, { label: "B", text: "Answer CO" }],
    critiquesByLabel: { A: ["crit of A"], B: [] },
    disagreement: "high",
    note: "split #1 picks: A, B",
  };
  const HEADS = ["## Verdict", "## Deciding constraint", "## Evidence that would change it", "## Points of contention", "## Dissent"];
  const inOrder = (s: string) => HEADS.map((h) => s.indexOf(h)).every((p, i, a) => p >= 0 && (i === 0 || p > a[i - 1]));
  it("rank", () => {
    expect(MODES.decide.rank("Q?", view)).toMatchInlineSnapshot(`
      "You are reviewing anonymized responses. Rank the positions best-first: the best one is the most rigorously argued and decisive.


      STEERING:
      Q?

      ### Response A
      Answer CA

      ### Response B
      Answer CO

      Respond with ONLY a JSON object in a \`\`\`json fence:
      {"ranking": ["A", "B"], "critiques": {"A": "one line", "B": "one line"}}
      "ranking" must list every label exactly once, best first."
    `);
  });
  it("opening", () => {
    expect(MODES.decide.answer("Q?")).toMatchInlineSnapshot(`
      "You are a decisive advisor. Take a clear, reasoned position on the question/decision below. Commit to one answer and justify it; do not hedge into 'it depends'. If a material constraint or missing evidence prevents a defensible choice, say Hold and what to defer instead of hedging. Name the constraint that decides it and the evidence that would change your position.

      ADDITIONAL STEERING:
      Q?"
    `);
  });
  it("chair, ranked", () => {
    const p = MODES.decide.chairman("Q?", dview);
    expect(p).toContain("best-first");
    expect(inOrder(p)).toBe(true);
    expect(p).toContain("No material disagreement identified.");
    expect(p).toMatchInlineSnapshot(`
      "You are the chairman. Issue ONE clear recommendation with its rationale, drawing on the council's positions below. Commit to a single answer, or to an explicit hold when a material constraint or evidence gap prevents a defensible choice.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      STEERING:
      Q?

      COUNCIL RESPONSES (best-first):
      #1 (Response A):
      Answer CA

      #2 (Response B):
      Answer CO

      PEER CRITIQUES (of each answer):
      - (Response A) crit of A

      DISAGREEMENT: high — split #1 picks: A, B

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <start with "Recommend: <one action>" or "Hold: <what to defer>", then the rationale. Hold only when a material constraint or evidence gap prevents a defensible choice.>

      ## Deciding constraint
      <the one binding constraint that decides this, in one to three sentences>

      ## Evidence that would change it
      <one concrete observation or threshold, and the action it would trigger, in one to three sentences>

      ## Points of contention
      <where members genuinely diverged, grounded in the peer critiques above — or "No material disagreement identified.">

      ## Dissent
      <the strongest minority argument, grounded in the anonymous responses and any peer critiques — or "None.">"
    `);
  });
  it("chair, quick", () => {
    const p = MODES.decide.chairman("Q?", dview, undefined, undefined, true);
    expect(p).toContain("roster order, unranked");
    expect(p).toMatch(/no peer ranking \(quick pass\); the responses are listed in roster order, not ranked\.$/);
    expect(inOrder(p)).toBe(true);
    expect(p).toMatchInlineSnapshot(`
      "You are the chairman. Issue ONE clear recommendation with its rationale, drawing on the council's positions below. Commit to a single answer, or to an explicit hold when a material constraint or evidence gap prevents a defensible choice.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      STEERING:
      Q?

      COUNCIL RESPONSES (roster order, unranked):
      #1 (Response A):
      Answer CA

      #2 (Response B):
      Answer CO

      PEER CRITIQUES (of each answer):
      - (Response A) crit of A

      DISAGREEMENT: high — split #1 picks: A, B

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <start with "Recommend: <one action>" or "Hold: <what to defer>", then the rationale. Hold only when a material constraint or evidence gap prevents a defensible choice.>

      ## Deciding constraint
      <the one binding constraint that decides this, in one to three sentences>

      ## Evidence that would change it
      <one concrete observation or threshold, and the action it would trigger, in one to three sentences>

      ## Points of contention
      <where members genuinely diverged, grounded in the responses themselves — or "No material disagreement identified.">

      ## Dissent
      <the strongest minority argument, grounded in the anonymous responses and any peer critiques — or "None.">

      NOTE: no peer ranking (quick pass); the responses are listed in roster order, not ranked."
    `);
  });
  it("chair, unranked fallback", () => {
    const p = MODES.decide.chairman("Q?", dview, undefined, undefined, false, true);
    expect(p).toContain("grounded in the responses themselves");
    expect(p).not.toContain("grounded in the peer critiques above");
    expect(p).toMatch(/not ranked\.$/);
    expect(p).toContain("No valid peer ballots were available");
    expect(p).toMatchInlineSnapshot(`
      "You are the chairman. Issue ONE clear recommendation with its rationale, drawing on the council's positions below. Commit to a single answer, or to an explicit hold when a material constraint or evidence gap prevents a defensible choice.
      Weigh the strength of the arguments themselves, not which source produced them. Do not refer to the responses by their labels (e.g. "Response A"); synthesize their content directly.

      STEERING:
      Q?

      COUNCIL RESPONSES (roster order, unranked):
      #1 (Response A):
      Answer CA

      #2 (Response B):
      Answer CO

      PEER CRITIQUES (of each answer):
      - (Response A) crit of A

      DISAGREEMENT: high — split #1 picks: A, B

      Output EXACTLY these markdown sections, in this order:
      ## Verdict
      <start with "Recommend: <one action>" or "Hold: <what to defer>", then the rationale. Hold only when a material constraint or evidence gap prevents a defensible choice.>

      ## Deciding constraint
      <the one binding constraint that decides this, in one to three sentences>

      ## Evidence that would change it
      <one concrete observation or threshold, and the action it would trigger, in one to three sentences>

      ## Points of contention
      <where members genuinely diverged, grounded in the responses themselves — or "No material disagreement identified.">

      ## Dissent
      <the strongest minority argument, grounded in the anonymous responses and any peer critiques — or "None.">

      NOTE: No valid peer ballots were available. Weigh each response on its merits. The responses are listed in roster order, not ranked."
    `);
  });
});
