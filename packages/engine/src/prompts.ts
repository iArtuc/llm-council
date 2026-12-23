import { BallotView } from "./anonymize.js";
import { ANSWER_CLIP_CHARS } from "./config.js";
import { AnonCouncilView } from "./types.js";

export function clip(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + "\n…[truncated]";
}

export function artifactBlock(artifact?: string): string {
  return artifact ? `\n\n--- ARTIFACT ---\n${artifact}\n--- END ARTIFACT ---` : "";
}

export function answerPrompt(question: string): string {
  return `Answer the following question as well as you can. Be direct and complete.\n\nQUESTION:\n${question}`;
}

export function rankPrompt(question: string, view: BallotView): string {
  const blocks = view.labels
    .map((l) => `### Response ${l.label}\n${clip(l.text, ANSWER_CLIP_CHARS)}`)
    .join("\n\n");
  const labels = view.labels.map((l) => l.label).join(", ");
  return [
    `You are reviewing anonymized answers to a question. Rank them best-first and critique each.`,
    ``,
    `QUESTION:\n${question}`,
    ``,
    blocks,
    ``,
    `Respond with ONLY a JSON object, no prose, in a \`\`\`json fence:`,
    `{"ranking": [${view.labels.map((l) => `"${l.label}"`).join(", ")}], "critiques": {${view.labels
      .map((l) => `"${l.label}": "one line"`)
      .join(", ")}}}`,
    `"ranking" must list every label exactly once, best first.`,
  ].join("\n");
}

/**
 * Retry prompt after a ranking failed to parse/validate. Feeds the model its own
 * bad output and the exact error so it can correct, instead of re-asking blindly.
 */
export function repairRankPrompt(
  question: string,
  view: BallotView,
  previousOutput: string,
  errorMessage: string,
): string {
  const labels = view.labels.map((l) => l.label);
  return [
    `Your previous ranking response was REJECTED: ${errorMessage}`,
    ``,
    `Your previous output was:`,
    previousOutput.slice(0, 1500),
    ``,
    `Return ONLY a single JSON object in a \`\`\`json fence — no prose, no extra keys, no line breaks inside string values.`,
    `It must rank every label exactly once, best first, using ONLY these labels: ${labels.join(", ")}.`,
    `{"ranking": [${labels.map((l) => `"${l}"`).join(", ")}], "critiques": {${labels
      .map((l) => `"${l}": "one line"`)
      .join(", ")}}}`,
    ``,
    `(Reminder of the question being judged: ${question})`,
  ].join("\n");
}

// Debate is intentionally non-anonymous: peers are identified by real name so members can address each other directly.
export function debatePrompt(
  question: string,
  yourAnswer: string,
  othersLatest: Array<{ label: string; text: string; critique: string }>,
  charBudget = 8000,
): string {
  const others = othersLatest
    .map((o) => clip(`### ${o.label}\n${o.text}\nCritique: ${o.critique}`, charBudget))
    .join("\n\n");
  return [
    `You are in a council debate. Here is the question, your current answer, and peers' latest answers + critiques.`,
    `QUESTION:\n${question}`,
    ``,
    `YOUR CURRENT ANSWER:\n${clip(yourAnswer, charBudget)}`,
    ``,
    `PEERS:\n${others}`,
    ``,
    `Respond with ONLY a JSON object in a \`\`\`json fence:`,
    `{"rebuttal": "short", "revised": "your possibly-updated full answer"}`,
  ].join("\n");
}

export function chairmanPrompt(question: string, view: AnonCouncilView): string {
  const ranked = view.answers
    .map((a, i) => `#${i + 1} (Response ${a.label}):\n${clip(a.text, ANSWER_CLIP_CHARS)}`)
    .join("\n\n");
  return [
    `You are the council chairman. Synthesize ONE best final answer to the question,`,
    `drawing on the council's answers below (listed best-first by peer ranking).`,
    `Weigh the strength of the arguments themselves, not which source produced them.`,
    `Do not mention the council or the ranking; just give the best answer.`,
    ``,
    `QUESTION:\n${question}`,
    ``,
    ranked,
  ].join("\n");
}

/** Parse a debate reply {rebuttal, revised}; falls back to raw text as revised. */
export function parseDebateReply(raw: string): { rebuttal: string; revised: string } {
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? raw;
  try {
    const o = JSON.parse(fence.slice(fence.indexOf("{"), fence.lastIndexOf("}") + 1));
    if (typeof o?.revised === "string") {
      return { rebuttal: String(o.rebuttal ?? ""), revised: o.revised };
    }
  } catch {
    /* fall through */
  }
  return { rebuttal: "", revised: raw.trim() };
}
