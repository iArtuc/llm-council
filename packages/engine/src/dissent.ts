import { disagreementScore } from "./disagreement.js";
import { Ballot, DissentContext, DissentEntry, EvidenceAssessmentResult, EvidenceStatus, MemberId, VerdictSections } from "./types.js";

/** Summarize first-pick agreement across ballots. */
export function disagreementNote(ballots: Ballot[]): string {
  const firsts = ballots.map((b) => b.order[0]).filter((x): x is MemberId => Boolean(x));
  if (firsts.length === 0) return "no rankings available";
  const counts = new Map<MemberId, number>();
  for (const f of firsts) counts.set(f, (counts.get(f) ?? 0) + 1);
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const [topId, topCount] = sorted[0];
  if (counts.size === 1) return `unanimous #1: ${topId}`;
  if (topCount > firsts.length / 2) return `majority #1: ${topId}`;
  return `split #1 picks: ${sorted.map(([id]) => id).join(", ")}`;
}

/** Collect peers' attributed critiques of each member's answer (reviewer !== member). */
export function buildDissentContext(ballots: Ballot[], memberIds: MemberId[]): DissentContext {
  const critiquesByMember: Record<MemberId, DissentEntry[]> = {};
  for (const m of memberIds) {
    const entries: DissentEntry[] = [];
    for (const b of ballots) {
      if (b.reviewer === m) continue;
      const text = b.critiques[m];
      if (text && text.trim()) entries.push({ reviewer: b.reviewer, text: text.trim() });
    }
    critiquesByMember[m] = entries;
  }
  return {
    critiquesByMember,
    disagreement: ballots.length ? disagreementScore(ballots) : "unknown",
    note: disagreementNote(ballots),
  };
}

const HEADER_RE = /^\s{0,3}#{2,3}\s*(verdict|points?\s+of\s+contention|contention|dissent)\s*(?::\s*)?$/gim;

/** Best-effort split of the chairman's markdown into sections. Never throws. */
export function parseVerdictSections(raw: string): VerdictSections {
  let text = raw.trim();
  const fence = text.match(/^```[a-z]*\n([\s\S]*?)\n```$/i);
  if (fence) text = fence[1].trim();

  const headers: Array<{ key: "verdict" | "contention" | "dissent"; start: number; end: number }> = [];
  for (const m of text.matchAll(HEADER_RE)) {
    const kw = m[1].toLowerCase();
    const key = kw.startsWith("verdict") ? "verdict" : kw.includes("dissent") ? "dissent" : "contention";
    headers.push({ key, start: m.index!, end: m.index! + m[0].length });
  }
  if (headers.length === 0) return { verdict: text };

  const found: Partial<Record<"verdict" | "contention" | "dissent", string>> = {};
  const preamble = text.slice(0, headers[0].start).trim();
  for (let i = 0; i < headers.length; i++) {
    const bodyEnd = i + 1 < headers.length ? headers[i + 1].start : text.length;
    const body = text.slice(headers[i].end, bodyEnd).trim();
    if (body && !found[headers[i].key]) found[headers[i].key] = body;
  }
  const out: VerdictSections = { verdict: found.verdict ?? preamble };
  if (found.contention) out.contention = found.contention;
  if (found.dissent) out.dissent = found.dissent;
  return out;
}

const DECIDE_HEADS: Array<[RegExp, "verdict" | "decidingConstraint" | "evidenceThatWouldChangeIt" | "contention" | "dissent"]> = [
  [/^verdict$/, "verdict"],
  [/^deciding\s+constraint$/, "decidingConstraint"],
  [/^evidence\s+that\s+would\s+change\s+it$/, "evidenceThatWouldChangeIt"],
  [/^(points?\s+of\s+)?contention$/, "contention"],
  [/^dissent$/, "dissent"],
];
/** The lower-case title of an H2/H3 line (closing hashes and one colon dropped), else undefined. String steps, not one regex: that backtracked for seconds on a long run of spaces. */
function decideHead(line: string): string | undefined {
  const m = line.match(/^\s{0,3}#{2,3}(.*)$/);
  const title = m?.[1].trim().replace(/\s#+$/, "").trimEnd().replace(/:$/, "").trim();
  return title && !/[#:]/.test(title) ? title.toLowerCase() : undefined;
}
const decideKey = (line: string) => { const t = decideHead(line); return t === undefined ? undefined : DECIDE_HEADS.find(([re]) => re.test(t))?.[1]; };
const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;

/** Closed fenced code blocks as [openLine, closeLine]; a closer uses the opener's char, is at least as long, and has no info string. */
function fenceSpans(lines: string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let open: { fence: string; at: number } | null = null;
  lines.forEach((line, i) => {
    if (!open) {
      const f = line.match(FENCE_OPEN);
      if (f) open = { fence: f[1], at: i };
      return;
    }
    const c = line.match(FENCE_CLOSE);
    if (c && c[1][0] === open.fence[0] && c[1].length >= open.fence.length) {
      spans.push([open.at, i]);
      open = null;
    }
  });
  return spans;
}

/** The reply's lines, unwrapped when its sections sit in one closing code fence (with or without prose before it). */
function decideLines(raw: string): string[] {
  const lines = raw.trim().split("\n");
  const [at, end] = fenceSpans(lines).at(-1) ?? [0, -1];
  if (end !== lines.length - 1) return lines;
  const before = lines.slice(0, at), inside = lines.slice(at + 1, -1);
  if (at > 0 && (before.some(decideKey) || !inside.some((l) => decideKey(l) === "verdict"))) return lines;
  return [...before, ...inside].join("\n").trim().split("\n");
}
const DISPOSITION_RE = /^[*_]*(recommend|hold)[*_]*\s*:.*[^\s*_]/i;

/** decide mode: split the chairman's reply into the five sections. Never throws. */
export function parseDecideSections(raw: string): VerdictSections {
  const lines = decideLines(raw);
  const text = lines.join("\n");

  const heads: Array<{ key: (typeof DECIDE_HEADS)[number][1]; at: number }> = [];
  const inCode = new Array<boolean>(lines.length).fill(false);
  for (const [a, b] of fenceSpans(lines)) for (let j = a; j <= b; j++) inCode[j] = true;
  lines.forEach((line, i) => {
    const key = inCode[i] ? undefined : decideKey(line);
    if (key) heads.push({ key, at: i });
  });

  const found: Partial<Record<(typeof DECIDE_HEADS)[number][1], string>> = {};
  heads.forEach((h, n) => {
    const body = lines.slice(h.at + 1, n + 1 < heads.length ? heads[n + 1].at : lines.length).join("\n").trim();
    if (body && !found[h.key]) found[h.key] = body;
  });
  const preamble = heads.length ? lines.slice(0, heads[0].at).join("\n").trim() : text;
  const verdict = found.verdict || preamble || "Verdict text missing.";
  const out: VerdictSections = { verdict };
  const d = verdict.split("\n").find((l) => l.trim())?.trim().replace(/^[-*>]\s+/, "").match(DISPOSITION_RE);
  if (d) out.disposition = d[1].toLowerCase() as "recommend" | "hold";
  for (const k of ["decidingConstraint", "evidenceThatWouldChangeIt", "contention", "dissent"] as const) {
    if (found[k]) out[k] = found[k];
  }
  return out;
}

const EVIDENCE_STATUSES: readonly EvidenceStatus[] = ["satisfied", "not_satisfied", "unclear"];
const EVIDENCE_KEY_LINE = /^[-*_\s]*(status|reports|rationale)[*_]*\s*:[*_]*\s*(.*)$/i;
const ANY_H2_H3 = /^\s{0,3}#{2,3}\s/;

/** decide evidence runs: pull the `## Evidence assessment` section (outside code fences) out of the chair's reply and check it
 *  against the parsed disposition and the report ids. `prose` is the reply without the section. Never throws. */
export function extractEvidenceAssessment(raw: string, ids: string[]): { prose: string; result: EvidenceAssessmentResult } {
  const lines = decideLines(raw);
  const inCode = new Array<boolean>(lines.length).fill(false);
  for (const [a, b] of fenceSpans(lines)) for (let j = a; j <= b; j++) inCode[j] = true;
  const at = lines.findIndex((l, i) => !inCode[i] && /^evidence\s+assessment$/.test(decideHead(l) ?? ""));
  if (at < 0) return { prose: lines.join("\n"), result: { ok: false, reason: "the chair's reply has no Evidence assessment section" } };
  let end = lines.findIndex((l, i) => i > at && !inCode[i] && ANY_H2_H3.test(l));
  if (end < 0) end = lines.length;
  const body = lines.slice(at + 1, end);
  const prose = [...lines.slice(0, at), ...lines.slice(end)].join("\n").trim();
  const bad = (reason: string) => ({ prose, result: { ok: false, reason } as EvidenceAssessmentResult });

  const f: Record<string, string> = {};
  let key: string | undefined;
  for (const [j, line] of body.entries()) {
    const m = inCode[at + 1 + j] ? null : line.match(EVIDENCE_KEY_LINE);
    if (m) {
      key = m[1].toLowerCase();
      if (key in f) return bad(`${key[0].toUpperCase()}${key.slice(1)} appears more than once`);
      f[key] = m[2];
    } else if (key === "rationale") f.rationale += `\n${line}`;
  }
  const status = f.status?.replace(/[\s*`]|^_+|_+$/g, "").toLowerCase() as EvidenceStatus | undefined;
  if (!status || !EVIDENCE_STATUSES.includes(status)) return bad("Status is missing or not satisfied | not_satisfied | unclear");
  const reports = (f.reports ?? "").split(/[,\s]+/).map((x) => x.replace(/[*_`]/g, "")).filter(Boolean);
  if (!reports.length) return bad("Reports line is missing");
  const unknown = reports.find((r) => !ids.includes(r));
  if (unknown !== undefined) return bad(`Reports names ${unknown}, which is not one of ${ids.join(", ")}`);
  const rationale = f.rationale?.trim();
  if (!rationale) return bad("Rationale is missing");
  const disposition = parseDecideSections(prose).disposition;
  if (!disposition) return bad("the verdict has no Recommend:/Hold: prefix");
  if (disposition === "recommend" && status !== "satisfied") return bad(`Recommend contradicts Status ${status}`);
  return { prose, result: { ok: true, status, reports: [...new Set(reports)], rationale } };
}
