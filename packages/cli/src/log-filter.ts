import type { CouncilMode, RunRecord } from "@council/engine";
import type { LogSince } from "./args.js";

export interface LogFilters {
  search?: string;
  mode?: CouncilMode;
  since?: LogSince;
  member?: string;
  limit?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LOG_LIMIT = 20;

/** True when one record passes every filter (filters AND together; `limit` is not applied). */
export function matchRun(r: RunRecord, f: LogFilters, nowMs: number): boolean {
  const needle = f.search?.toLowerCase();
  const cutoff = f.since ? ("dateMs" in f.since ? f.since.dateMs : nowMs - f.since.days * DAY_MS) : undefined;
  if (f.mode && r.mode !== f.mode) return false;
  if (f.member !== undefined && !(r.members ?? []).includes(f.member)) return false;
  if (cutoff !== undefined && !(Date.parse(r.timestamp) >= cutoff)) return false;
  if (needle !== undefined) {
    const t = r.transcript;
    const hay = `${r.question ?? ""}\n${t?.verdict ?? t?.singleMemberAnswer?.text ?? t?.soloReview?.text ?? ""}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

/** Filters over records already ordered newest first; `limit` applies last. */
export function filterRuns(records: RunRecord[], f: LogFilters, nowMs: number): RunRecord[] {
  return records.filter((r) => matchRun(r, f, nowMs)).slice(0, f.limit ?? DEFAULT_LOG_LIMIT);
}
