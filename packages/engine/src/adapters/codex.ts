import { CouncilMember, Effort, MemberError, MemberHygiene, MemberUsage } from "../types.js";
import { schemaFile } from "./schema-file.js";
import { spawnStream } from "./spawn.js";

/** One JSONL event line longer than this (a tool's full output, say) is skipped unparsed. */
const MAX_EVENT_LINE_CHARS = 4_000_000;

/**
 * Runs `codex exec --json`: stdout is a JSONL event stream; the answer is the last
 * `agent_message` item (what plain mode prints) and `turn.completed` carries tokens.
 */
export function codexAdapter(model?: string, effort?: Effort, hygiene: MemberHygiene = {}, cwd?: string): CouncilMember {
  return {
    id: "codex",
    name: "Codex",
    reportsSpawn: true,
    ask(prompt, signal, opts) {
      // exec refuses non-git cwds without this; its default sandbox is read-only either way.
      const args = ["exec", "--skip-git-repo-check", "--json"];
      if (!hygiene.keepSessions) args.push("--ephemeral");
      if (hygiene.neutral) args.push("--ignore-user-config"); // auth still comes from CODEX_HOME
      // --output-schema only takes a file path; it is removed when the call ends.
      const schema = opts?.jsonSchema ? schemaFile(opts.jsonSchema) : undefined;
      if (schema) args.push("--output-schema", schema.path);
      args.push("-"); // read the prompt from stdin
      if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
      if (model) args.push("-m", model);
      return withCleanup(codexEvents(spawnStream("codex", "codex", args, signal, prompt, opts?.onSpawn, cwd), opts?.onUsage), schema?.cleanup);
    },
  };
}

async function* withCleanup(stream: AsyncIterable<string>, cleanup?: () => void): AsyncIterable<string> {
  try { yield* stream; } finally { cleanup?.(); }
}

/**
 * Parse the JSONL stream as it arrives, keeping only the last agent message, usage and
 * failure. Yields "" (a heartbeat) per stdout chunk so runMember sees a live CLI, then
 * the answer once the stream ends. Earlier agent messages are preambles, so nothing
 * can be streamed as the answer until the turn is over.
 */
export async function* codexEvents(
  stream: AsyncIterable<string>,
  onUsage?: (u: MemberUsage) => void,
  maxLineChars = MAX_EVENT_LINE_CHARS,
): AsyncIterable<string> {
  const parser = codexEventParser();
  let pending = "";
  let skipping = false;
  // Tokens spent are reported once, even when the turn fails or codex exits nonzero.
  const flush = () => {
    if (!skipping) parser.push(pending);
    pending = "";
    const usage = parser.usage();
    if (usage) onUsage?.(usage);
  };
  try {
    for await (const chunk of stream) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (skipping) { skipping = false; continue; } // tail of an oversized line
        parser.push(line);
      }
      if (pending.length > maxLineChars) { pending = ""; skipping = true; }
      yield "";
    }
  } catch (e) {
    flush();
    // codex exits nonzero on a failed turn; its reason is in the event stream, not stderr.
    if (e instanceof MemberError && e.kind === "exit") {
      try { parser.finish(); } catch (pe) {
        if (pe instanceof MemberError) throw new MemberError("codex", "exit", `${e.message}: ${pe.message}`, e.raw || pe.raw);
      }
    }
    throw e;
  }
  flush();
  yield parser.finish().text;
}

function codexEventParser() {
  let sawEvent = false;
  const plain: string[] = []; // only kept until the first event, for the format-drift fallback
  let text: string | undefined;
  let turnFailed: string | undefined;
  let errorEvent: string | undefined;
  let failureLine = "";
  let usage: MemberUsage | undefined;
  return {
    push(line: string) {
      let e: any;
      if (line.trim().startsWith("{")) {
        try { e = JSON.parse(line); } catch { /* not an event */ }
      }
      if (typeof e?.type !== "string") {
        if (!sawEvent) plain.push(line);
        return;
      }
      sawEvent = true;
      plain.length = 0;
      if (e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string") {
        text = e.item.text;
      } else if (e.type === "turn.completed" && e.usage) {
        usage = {
          inputTokens: (usage?.inputTokens ?? 0) + (Number(e.usage.input_tokens) || 0),
          outputTokens: (usage?.outputTokens ?? 0) + (Number(e.usage.output_tokens) || 0),
        };
      } else if (e.type === "turn.failed" || e.type === "error") {
        const why = e.error?.message ?? e.message ?? e.type;
        if (e.type === "turn.failed") turnFailed = why;
        else errorEvent = why;
        failureLine = line.slice(0, 8192);
      }
    },
    usage: () => usage,
    /** The answer; stdout with no JSON events at all (format drift) is returned unchanged. */
    finish(): { text: string } {
      if (!sawEvent) return { text: plain.join("\n") };
      // A failed turn's earlier agent message is only a preamble, never the answer.
      const failure = turnFailed ?? (text === undefined ? errorEvent : undefined);
      if (failure) throw new MemberError("codex", "exit", `codex error: ${failure}`, failureLine);
      return { text: text ?? "" };
    },
  };
}
