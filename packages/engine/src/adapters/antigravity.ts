import { CouncilMember, Effort, MemberError, MemberUsage } from "../types.js";
import { spawnStream } from "./spawn.js";

/**
 * Google's Antigravity CLI (`agy`) — the successor to the Gemini CLI, which stops
 * serving individual-tier requests on 2026-06-18. `agy --print <prompt>` runs one
 * prompt non-interactively and emits the plain-text answer on stdout (verified to
 * work under a piped/subprocess non-TTY, so no PTY shim is needed).
 *
 * The member id stays `gemini` so existing rosters, `--members`, and chairman
 * selections keep working; only the backing CLI and display name change.
 */
export function antigravityAdapter(model?: string, effort?: Effort, cwd?: string): CouncilMember {
  return {
    id: "gemini",
    name: "Gemini (Antigravity CLI)",
    reportsSpawn: true,
    ask(prompt, signal, opts) {
      // shortcut: agy reads stdin only as undocumented stream-json, so the prompt stays in argv
      // (visible in `ps`, 128 KiB per-arg cap on Linux); move it once agy documents a text stdin mode.
      const args = ["-p", prompt];
      // agy refuses --json-schema unless the output format is json (exits at once otherwise).
      if (opts?.jsonSchema) args.push("--output-format", "json", "--json-schema", JSON.stringify(opts.jsonSchema));
      if (effort) args.push("--effort", effort);
      if (model) args.push("--model", model);
      const stream = spawnStream("gemini", "agy", args, signal, undefined, opts?.onSpawn, cwd);
      return opts?.jsonSchema ? envelopeAnswer(stream, opts.onUsage) : stream;
    },
  };
}

/** Reads an `agy --output-format json` envelope: `structured_output` when present, else `response`. */
async function* envelopeAnswer(stream: AsyncIterable<string>, onUsage?: (u: MemberUsage) => void): AsyncIterable<string> {
  let out = "";
  try {
    for await (const chunk of stream) out += chunk;
  } catch (e) {
    // A failed call may still have printed its envelope: keep the reason and the tokens it spent.
    if (e instanceof MemberError && e.kind === "exit" && out.trim()) {
      let why = out.trim().slice(-500);
      try { parseEnvelope(out, onUsage); } catch (pe) { why = (pe as Error).message; }
      throw new MemberError("gemini", "exit", `${e.message}: ${why}`, e.raw || out.slice(-8192));
    }
    throw e;
  }
  yield parseEnvelope(out, onUsage);
}

/** The answer text; output that is not an envelope (no string `status`) is returned as is. Usage is reported before an error throws. */
function parseEnvelope(out: string, onUsage?: (u: MemberUsage) => void): string {
  let env: any;
  try { env = JSON.parse(out.trim()); } catch { return out; }
  if (typeof env?.status !== "string") return out;
  const u = env.usage;
  if (typeof u?.input_tokens === "number") onUsage?.({ inputTokens: u.input_tokens, outputTokens: u.output_tokens });
  if (env.status !== "SUCCESS") throw new MemberError("gemini", "exit", `agy error: ${String(env.response || env.status).slice(0, 500)}`, out);
  return env.structured_output != null ? JSON.stringify(env.structured_output) : String(env.response ?? "");
}
