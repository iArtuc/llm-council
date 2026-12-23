/** CLI-only presentation policy (kept out of engine config). */
export const CLI_HEARTBEAT_INTERVAL_MS = 15_000;
export const CLI_HEARTBEAT_THRESHOLD_MS = 20_000;

/** "5s" under a minute; "1m12s" (zero-padded seconds) at/above a minute. */
export function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(s % 60).padStart(2, "0")}s`;
}

function approxChars(chars: number): string {
  return chars >= 1000 ? `~${(chars / 1000).toFixed(1)}k chars` : `~${chars} chars`;
}

export function formatHeartbeat(name: string, elapsedMs: number, chars: number): string {
  return `· still working: ${name} (${fmtElapsed(elapsedMs)}, ${approxChars(chars)})`;
}
