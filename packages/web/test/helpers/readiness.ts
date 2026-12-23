import type { LocalCheck } from "@council/engine";

const check = (memberId: string, install: LocalCheck["install"]): LocalCheck => ({
  memberId, tag: "qwen3.5:27b", private: false, endpoint: "http://127.0.0.1:1", cli: "ok", daemon: "reachable", install, ready: install === "installed",
  ...(install === "missing" ? { reason: "not in /api/tags" } : {}),
});

/** A readiness stub with every local model installed and its CLI ok: no real Ollama is reached. */
export const readyReadiness = async (ids: string[]): Promise<LocalCheck[]> => ids.map((id) => check(id, "installed"));
/** Every local model reported missing from the inventory (CLI ok). */
export const missingReadiness = async (ids: string[]): Promise<LocalCheck[]> => ids.map((id) => check(id, "missing"));
