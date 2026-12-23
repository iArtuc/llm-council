/**
 * Reasoning models (e.g. DeepSeek-R1) wrap their chain-of-thought in
 * <think>…</think> before the real answer. Those blocks bloat downstream prompts
 * and — worse — their stray braces break JSON extraction at the ranking/debate
 * stages. `stripThink` removes complete blocks plus any dangling unclosed block.
 *
 * It is a no-op on text without think tags, so it is safe to apply defensively.
 */
export function stripThink(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "") // complete blocks
    .replace(/<think>[\s\S]*$/i, "") // a truncated, never-closed trailing block
    .trim();
}
