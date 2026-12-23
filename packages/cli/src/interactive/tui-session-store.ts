import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveCouncilHome } from "@council/engine";
import type { SessionConfig } from "./session.js";

function sessionPath(): string {
  return join(resolveCouncilHome(), "tui-session.json");
}

/** Load the last TUI session config; returns null if missing or invalid. */
export async function loadLastSession(): Promise<Partial<SessionConfig> | null> {
  const p = sessionPath();
  let raw: string;
  try {
    raw = await readFile(p, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const cfg = parsed as any;
  if (!cfg || typeof cfg !== "object") return null;
  if (!Array.isArray(cfg.members) || !cfg.mode || !cfg.effort || !cfg.chairman || cfg.rounds === undefined) return null;
  return { members: cfg.members, mode: cfg.mode, effort: cfg.effort, chairman: cfg.chairman, rounds: cfg.rounds };
}

/** Save the current session config (0600); creates the dir (0700). */
export async function saveLastSession(config: SessionConfig): Promise<void> {
  const p = sessionPath();
  await mkdir(resolveCouncilHome(), { recursive: true, mode: 0o700 });
  await writeFile(p, JSON.stringify(config, null, 2), { mode: 0o600 });
}
