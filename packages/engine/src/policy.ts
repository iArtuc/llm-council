import type { ChairmanSetting } from "./types.js";

/** Members that run a local Ollama model; the only ones a local-only workspace may use. */
export const LOCAL_ONLY_MEMBERS = ["local-qwen", "local-deepseek", "local-gemma"];

export interface WorkspacePolicy {
  version: 1;
  workspace: string;
  localOnly: boolean;
  noSave: boolean;
}

export interface PolicyInput { members: string[]; chairman: ChairmanSetting; noSave: boolean }
export type PolicyResult = PolicyInput & { dropped: string[] } | { error: string };

/** The run options a workspace policy allows, given the merged ones (pure). */
export function applyPolicy(policy: Pick<WorkspacePolicy, "localOnly" | "noSave">, input: PolicyInput): PolicyResult {
  let { members, chairman } = input;
  let dropped: string[] = [];
  if (policy.localOnly) {
    const keep = members.filter((m) => LOCAL_ONLY_MEMBERS.includes(m));
    dropped = members.filter((m) => !LOCAL_ONLY_MEMBERS.includes(m));
    if (keep.length === 0) return { error: "Workspace policy requires at least one local Ollama member" };
    members = keep;
    if (chairman.mode === "fixed" && !LOCAL_ONLY_MEMBERS.includes(chairman.id)) chairman = { mode: "voted" };
  }
  return { members, chairman, noSave: input.noSave || policy.noSave, dropped };
}
