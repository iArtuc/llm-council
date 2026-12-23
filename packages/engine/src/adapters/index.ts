import { MEMBER_REGISTRY } from "../registry.js";
import { CouncilMember, Effort, MemberId } from "../types.js";

export function buildRoster(ids: MemberId[], effort?: Effort, cwd?: string): CouncilMember[] {
  const seen = new Set<MemberId>();
  return ids
    .filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
    .map((id) => {
      const def = MEMBER_REGISTRY[id];
      if (!def) throw new Error(`unknown member: ${id}`);
      return def.makeAdapter(effort, cwd);
    });
}

export const ALL_MEMBERS = Object.keys(MEMBER_REGISTRY);
export { claudeAdapter } from "./claude.js";
export { codexAdapter } from "./codex.js";
export { antigravityAdapter } from "./antigravity.js";
export { ollamaHttpAdapter } from "./ollama-http.js";
