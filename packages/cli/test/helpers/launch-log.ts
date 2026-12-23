// Launch accounting for the cli-subprocess project (pure): one JSON line per real CLI child.
export interface LaunchLine { file: string; pid: number; start: number; end: number; code: number | null; signal: string | null; watchdogKill: boolean }
export interface LaunchSummary { count: number; peak: number; watchdogKills: number }

export const LAUNCH_CAP = 15;
export const PEAK_CAP = 2;

export function summarize(lines: LaunchLine[]): LaunchSummary {
  // Half-open intervals: at a tied millisecond the end counts before the start, so back-to-back children are not "concurrent".
  const events = lines.flatMap((l) => [[l.start, 1], [l.end, 0]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let live = 0, peak = 0;
  for (const [, kind] of events) { live += kind === 1 ? 1 : -1; peak = Math.max(peak, live); }
  return { count: lines.length, peak, watchdogKills: lines.filter((l) => l.watchdogKill).length };
}

export function check(s: LaunchSummary, cap = LAUNCH_CAP): void {
  if (s.count > cap) throw new Error(`cli-subprocess launched ${s.count} children, over the cap of ${cap}`);
  if (s.peak > PEAK_CAP) throw new Error(`cli-subprocess peak concurrency ${s.peak} is over ${PEAK_CAP}`);
  if (s.watchdogKills > 0) throw new Error(`cli-subprocess watchdog killed ${s.watchdogKills} child(ren)`);
}
