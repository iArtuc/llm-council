// Per-run usage table for the web UI. Same aggregation as the engine's summarizeUsage
// (packages/engine/src/usage-summary.ts), rendered as HTML; pure so it can be unit-tested.

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Keep equal to UNRANKED_NOTE in packages/engine/src/outcome.ts (a web test asserts it).
const UNRANKED_NOTE = "No valid ballots. Synthesizing unranked opening responses. Debate skipped.";

/** Text for the ranking area: the unranked note on the fallback, else the leaderboard line. */
export function rankingsText(ev) {
  if (ev.fallback) return UNRANKED_NOTE;
  return "Leaderboard: " + ev.leaderboard.map((l) => `${l.memberId} (${l.points.toFixed(2)})`).join("  >  ");
}

/** Text for the ranking area when the run failed: keeps the unranked note when the fallback chair failed. */
export function failedText(t) {
  const msg = `Council failed: ${t.error}`;
  return t.rankingFallback ? `${UNRANKED_NOTE}\n${msg}` : msg;
}

function fmtMs(ms) {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

const fmtTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** HTML for transcript.stageTimings + transcript.usage, or "" when the run reported none. */
export function renderUsageHtml(t) {
  const stages = t?.stageTimings ?? [];
  const usage = t?.usage ?? [];
  if (!stages.length && !usage.length) return "";
  let html = "";
  if (stages.length) {
    const total = stages.reduce((a, s) => a + s.elapsedMs, 0);
    const parts = stages.map((s) => `${esc(s.stage)}${s.round ? ` ${s.round}` : ""} ${fmtMs(s.elapsedMs)}`);
    html += `<div class="usage-stages">${parts.join(" · ")} · total ${fmtMs(total)}</div>`;
  }
  const by = new Map();
  for (const u of usage) {
    const m = by.get(u.memberId) ?? { calls: 0, failed: 0, ms: 0 };
    m.calls += u.calls ?? 1;
    if (!u.ok) m.failed++;
    m.ms += u.elapsedMs;
    if (u.inputTokens !== undefined) m.in = (m.in ?? 0) + u.inputTokens;
    if (u.outputTokens !== undefined) m.out = (m.out ?? 0) + u.outputTokens;
    if (u.costUsd !== undefined) m.cost = (m.cost ?? 0) + u.costUsd;
    by.set(u.memberId, m);
  }
  if (by.size) {
    const rows = [...by].map(([id, m]) => {
      const tokens = m.in !== undefined || m.out !== undefined ? `${fmtTokens(m.in ?? 0)} / ${fmtTokens(m.out ?? 0)}` : "—";
      const cost = m.cost !== undefined ? `$${m.cost.toFixed(2)}` : "—";
      const calls = `${m.calls}${m.failed ? ` (${m.failed} failed)` : ""}`;
      return `<tr><td>${esc(id)}</td><td>${calls}</td><td>${fmtMs(m.ms)}</td><td>${tokens}</td><td>${cost}</td></tr>`;
    });
    html += `<table class="usage-table"><thead><tr><th>member</th><th>calls</th><th>time</th><th>tokens in / out</th><th>≈ cost</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
  }
  return html;
}
