import { CouncilMember, Effort, MemberError, MemberHygiene, MemberUsage } from "../types.js";
import { spawnStream } from "./spawn.js";

/**
 * Runs `claude -p --output-format json`: print mode emits the answer only at the end
 * either way, and the json envelope adds token/cost usage. A call with a JSON schema
 * adds `--json-schema`; the validated object comes back in `structured_output`.
 */
export function claudeAdapter(model?: string, effort?: Effort, hygiene: MemberHygiene = {}, cwd?: string): CouncilMember {
  return {
    id: "claude",
    name: "Claude",
    reportsSpawn: true,
    ask(prompt, signal, opts) {
      // Prompt on stdin: no per-argument size limit, and not visible in `ps`.
      const args = ["-p", "--output-format", "json"];
      if (opts?.jsonSchema) args.push("--json-schema", JSON.stringify(opts.jsonSchema));
      if (effort) args.push("--effort", effort);
      if (model) args.push("--model", model);
      if (!hygiene.keepSessions) args.push("--no-session-persistence");
      // No `--tools ""`: structured output may ride on an internal tool, and read-only cwd tools are a small bias.
      if (hygiene.neutral) args.push("--safe-mode", "--strict-mcp-config");
      return envelopeAnswer(spawnStream("claude", "claude", args, signal, prompt, opts?.onSpawn, cwd), opts?.onUsage);
    },
  };
}

async function* envelopeAnswer(stream: AsyncIterable<string>, onUsage?: (u: MemberUsage) => void): AsyncIterable<string> {
  let out = "";
  try {
    for await (const chunk of stream) out += chunk;
  } catch (e) {
    // A failed `claude -p` puts its reason in the stdout envelope; stderr is usually empty.
    if (e instanceof MemberError && e.kind === "exit" && out.trim()) {
      let why = out.trim().slice(-500);
      try { parseClaudeEnvelope(out, onUsage); } catch (pe) { if (pe instanceof MemberError) why = pe.message; }
      throw new MemberError("claude", "exit", `${e.message}: ${why}`, e.raw || out.slice(-8192));
    }
    throw e;
  }
  yield parseClaudeEnvelope(out, onUsage).text;
}

/** Extract the answer from a `claude -p --output-format json` envelope (an array of
 *  messages when verbose is on). Non-JSON output is returned unchanged. */
export function parseClaudeResult(stdout: string): string {
  return parseClaudeEnvelope(stdout).text;
}

/** Reports usage via `onUsage` before throwing on an error envelope: a failed call still spent tokens. */
function parseClaudeEnvelope(stdout: string, onUsage?: (u: MemberUsage) => void): { text: string } {
  let parsed: any;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { text: stdout };
  }
  const result = Array.isArray(parsed) ? parsed.filter((m) => m?.type === "result").pop() : parsed;
  if (!result || typeof result !== "object") return { text: stdout };
  const usage = claudeUsage(result);
  if (usage) onUsage?.(usage);
  if (result.is_error) {
    throw new MemberError("claude", "exit", `claude error: ${(typeof result.result === "string" && result.result) || result.subtype || "unknown"}`, stdout);
  }
  const text =
    result.structured_output !== undefined && result.structured_output !== null
      ? JSON.stringify(result.structured_output)
      : typeof result.result === "string" ? result.result : stdout;
  return { text };
}

function claudeUsage(result: any): MemberUsage | undefined {
  const u = result.usage;
  const usage: MemberUsage = {};
  if (u && typeof u === "object") {
    const n = (v: unknown) => (typeof v === "number" ? v : 0);
    usage.inputTokens = n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens);
    if (typeof u.output_tokens === "number") usage.outputTokens = u.output_tokens;
  }
  if (typeof result.total_cost_usd === "number") usage.costUsd = result.total_cost_usd;
  return Object.keys(usage).length ? usage : undefined;
}
