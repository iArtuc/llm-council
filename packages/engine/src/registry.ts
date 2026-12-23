import { claudeAdapter } from "./adapters/claude.js";
import { codexAdapter } from "./adapters/codex.js";
import { antigravityAdapter } from "./adapters/antigravity.js";
import { ollamaHttpAdapter, parseOllamaCliHost } from "./adapters/ollama-http.js";
import { CouncilMember, Effort, MemberHygiene, MemberId } from "./types.js";

export interface MemberDef {
  id: MemberId;
  name: string;
  supportsEffort: boolean;
  makeAdapter(effort?: Effort, cwd?: string): CouncilMember;
}

const LOCAL_TAGS: Record<string, string> = { "local-deepseek": "deepseek-r1:32b", "local-gemma": "gemma4:26b" };

/** The Ollama tag a local member runs, or undefined for a non-local id. Only local-qwen honours
 *  COUNCIL_LOCAL_MODEL (for users who keep a different Qwen pulled); read at call time, not import. */
export function localModelTag(id: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (id === "local-qwen") return env.COUNCIL_LOCAL_MODEL || "qwen3.5:27b"; // empty means unset
  return LOCAL_TAGS[id];
}

/** Read at roster-build time (not import time) so a changed env applies to the next run. */
export function hygieneFromEnv(): MemberHygiene {
  return { keepSessions: process.env.COUNCIL_KEEP_SESSIONS === "1", neutral: process.env.COUNCIL_NEUTRAL !== "0" };
}

/** A local member over Ollama's HTTP API at `OLLAMA_HOST` (read per call, Ollama's own rules). */
const local = (id: MemberId, spec: { name: string; model: string; reasoning?: boolean }) =>
  ollamaHttpAdapter(id, spec, () => parseOllamaCliHost(process.env.OLLAMA_HOST));

export const MEMBER_REGISTRY: Record<MemberId, MemberDef> = {
  claude: { id: "claude", name: "Claude", supportsEffort: true, makeAdapter: (e, cwd) => claudeAdapter(undefined, e, hygieneFromEnv(), cwd) },
  codex: { id: "codex", name: "Codex", supportsEffort: true, makeAdapter: (e, cwd) => codexAdapter(undefined, e, hygieneFromEnv(), cwd) },
  // Gemini CLI is sunset 2026-06-18; the Google voice now runs via Antigravity's `agy`.
  gemini: { id: "gemini", name: "Gemini (Antigravity CLI)", supportsEffort: true, makeAdapter: (e, cwd) => antigravityAdapter(undefined, e, cwd) },
  "local-qwen": {
    id: "local-qwen",
    name: "Local Qwen 3.5 27B",
    supportsEffort: false,
    makeAdapter: () =>
      local("local-qwen", { name: "Local Qwen 3.5 27B", model: localModelTag("local-qwen")! }),
  },
  "local-deepseek": {
    id: "local-deepseek",
    name: "Local DeepSeek-R1 32B",
    supportsEffort: false,
    makeAdapter: () =>
      local("local-deepseek", { name: "Local DeepSeek-R1 32B", model: localModelTag("local-deepseek")!, reasoning: true }),
  },
  "local-gemma": {
    id: "local-gemma",
    name: "Local Gemma 4 26B",
    supportsEffort: false,
    makeAdapter: () =>
      local("local-gemma", { name: "Local Gemma 4 26B", model: localModelTag("local-gemma")! }),
  },
};

export function memberCatalog(): Array<{ id: MemberId; name: string }> {
  return Object.values(MEMBER_REGISTRY).map((m) => ({ id: m.id, name: m.name }));
}
