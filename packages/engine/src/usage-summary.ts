import { MemberId, Transcript } from "./types.js";

function fmtMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** Human-readable usage lines for a finished run: wall-clock per stage, then per member
 *  calls / summed member time / tokens and cost where the CLI reported them. */
export function summarizeUsage(t: Transcript): string[] {
  const lines: string[] = [];
  if (t.stageTimings?.length) {
    const total = t.stageTimings.reduce((a, s) => a + s.elapsedMs, 0);
    const parts = t.stageTimings.map((s) => `${s.stage}${s.round ? ` ${s.round}` : ""} ${fmtMs(s.elapsedMs)}`);
    lines.push(`stages: ${parts.join(" · ")} · total ${fmtMs(total)}`);
  }
  const by = new Map<MemberId, { calls: number; failed: number; ms: number; in?: number; out?: number; cost?: number }>();
  for (const u of t.usage ?? []) {
    const m = by.get(u.memberId) ?? { calls: 0, failed: 0, ms: 0 };
    m.calls += u.calls ?? 1;
    if (!u.ok) m.failed++;
    m.ms += u.elapsedMs;
    if (u.inputTokens !== undefined) m.in = (m.in ?? 0) + u.inputTokens;
    if (u.outputTokens !== undefined) m.out = (m.out ?? 0) + u.outputTokens;
    if (u.costUsd !== undefined) m.cost = (m.cost ?? 0) + u.costUsd;
    by.set(u.memberId, m);
  }
  const width = Math.max(0, ...[...by.keys()].map((id) => id.length));
  for (const [id, m] of by) {
    const bits = [`${m.calls} call${m.calls === 1 ? "" : "s"}${m.failed ? ` (${m.failed} failed)` : ""}`, fmtMs(m.ms)];
    if (m.in !== undefined || m.out !== undefined) bits.push(`${fmtTokens(m.in ?? 0)} in / ${fmtTokens(m.out ?? 0)} out`);
    if (m.cost !== undefined) bits.push(`≈$${m.cost.toFixed(2)}`);
    lines.push(`${id.padEnd(width)}  ${bits.join(" · ")}`);
  }
  return lines;
}
