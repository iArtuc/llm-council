import type { Panel } from "./panel-state.js";

import { UNRANKED_NOTE, type CouncilEvent, type LeaderboardEntry } from "@council/engine";

/** Log line for a `rankings` event: the unranked note on the fallback, else nothing (the leaderboard panel shows it). */
export function rankingsLogLine(e: Extract<CouncilEvent, { type: "rankings" }>): string | undefined {
  return e.fallback ? UNRANKED_NOTE : undefined;
}

/** The leaderboard to show for a rankings event: none on the unranked fallback (the log carries the note). */
export function rankingsLeaderboard(e: Extract<CouncilEvent, { type: "rankings" }>): LeaderboardEntry[] | null {
  return e.fallback ? null : e.leaderboard;
}

export type Phase = "queued" | "awaiting" | "streaming" | "stalling" | "done" | "failed";

/** When a quiet-but-running member reads as "stalling". Kept below the engine idle
 *  limit so the warning shows before the engine would abort. */
export const STALL_AFTER_MS = 10_000;
const GRACE_WARN_RATIO = 0.8;
const IDLE_WARN_RATIO = 0.8;
const CEILING_WARN_RATIO = 0.9;

export function memberPhase(p: Panel, now: number): Phase {
  if (p.state === "queued") return "queued";
  if (p.state === "done") return "done";
  if (p.state === "failed") return "failed";
  if (p.chars === 0) return "awaiting";
  if (now - p.lastChunkMs >= Math.min(STALL_AFTER_MS, p.idleMs)) return "stalling";
  return "streaming";
}

/** Close to one of the member's engine-declared deadlines. Presentational hint only. */
export function approachingTimeout(p: Panel, now: number): boolean {
  if (p.state !== "running") return false;
  if (p.chars === 0) return now - p.startMs >= p.firstOutputGraceMs * GRACE_WARN_RATIO;
  return now - p.lastChunkMs >= p.idleMs * IDLE_WARN_RATIO
    || now - p.startMs >= p.hardCeilingMs * CEILING_WARN_RATIO;
}

export function runProgress(
  panels: Record<string, Panel>,
  stageMembers: string[],
  runStartMs: number,
  now: number,
): { done: number; total: number; elapsedMs: number } {
  let done = 0;
  for (const id of stageMembers) {
    const st = panels[id]?.state;
    if (st === "done" || st === "failed") done++;
  }
  return { done, total: stageMembers.length, elapsedMs: runStartMs ? now - runStartMs : 0 };
}

/** Port of web/public/app.js renderStream: drop completed <think>…</think> blocks,
 *  hide an open (unclosed) one. */
export function collapseThink(raw: string): { visible: string; thinking: boolean } {
  let visible = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const open = visible.lastIndexOf("<think>");
  const thinking = open !== -1;
  if (thinking) visible = visible.slice(0, open);
  return { visible, thinking };
}

export function tailLines(s: string, n: number): string {
  return s.split("\n").slice(-n).join("\n");
}

export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${(ms / 1000).toFixed(s < 10 ? 1 : 0)}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}
