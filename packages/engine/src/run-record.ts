import { parseVerdictSections } from "./dissent.js";
import { coverageFromPatch, findingsStatusSentence, isCompletePatch, type CoverageFile } from "./findings.js";
import type { RecheckPayload } from "./recheck.js";
import { SkippedMember, failureLine, runOutcome, skippedLine, stageFailures } from "./outcome.js";
import { CouncilMode, Effort, Finding, FindingsResult, Transcript } from "./types.js";
import { summarizeUsage } from "./usage-summary.js";

export type GitDiffSource = {
  kind: "git-diff";
  selector: "worktree" | "staged" | "base";
  base?: string;
  baseSha: string;
  headSha: string;
  paths: string[];
  omitted: { untracked: string[]; binary: string[] };
  /** Working-tree files attached beside the diff as reference material (artifact = patch + heading + their frames). */
  contextFiles?: Array<{ path: string; bytes: number; chars: number }>;
  /** Half-open character range of Git's patch inside `artifact`, taken at assembly (never found by searching the text). */
  patchRange?: { start: number; end: number };
  /** `--include-untracked` runs: the named untracked files rendered as additions inside the patch range (never staged). */
  includeUntracked?: true;
  untrackedAdded?: string[];
};
export type FilesSource = { kind: "files"; files: Array<{ path: string; bytes: number; chars: number }> };
/** Fresh evidence reports attached to a saved Hold: the manifest in report order, the Hold's criteria and how much of the old snapshot came along. */
export type EvidenceSource = {
  kind: "evidence";
  reports: Array<{ id: string; path: string; bytes: number; chars: number }>;
  criteria: { hold: string; decidingConstraint: string; evidenceThatWouldChangeIt: string };
  snapshot: "whole" | "omitted" | "none";
  omittedContext: string[];
  /** The question typed with the follow (the record's `question` stays the parent's). */
  steering?: string;
};
export type ArtifactSource = GitDiffSource | FilesSource | EvidenceSource;

export interface RunRecord {
  runId: string;
  parentRunId?: string;
  /** CLI runs only: git top-level (or real cwd) the run was started in. */
  workspace?: string;
  timestamp: string; // ISO 8601, supplied by caller
  mode: CouncilMode;
  effort: Effort;
  members: string[];
  question: string;
  artifact?: string;
  artifactSource?: ArtifactSource;
  /** Wall-clock budget (seconds) the run was started with, when one applied. */
  deadlineSec?: number;
  /** Members the doctor preflight dropped before the run. */
  skippedMembers?: SkippedMember[];
  transcript: Transcript;
  /** Absent for an ordinary run. A recheck child holds its parent in parentRunId and its rows here. */
  kind?: "recheck";
  recheck?: RecheckPayload;
}

export function buildRunRecord(
  transcript: Transcript,
  meta: {
    timestamp: string; mode: CouncilMode; effort: Effort;
    members: string[]; artifact?: string; artifactSource?: ArtifactSource; parentRunId?: string; workspace?: string;
    deadlineSec?: number; skippedMembers?: SkippedMember[];
    /** Overrides the transcript's question (an evidence follow-up keeps the parent's; its transcript holds the steering). */
    question?: string;
  },
): RunRecord {
  return {
    runId: transcript.runId,
    ...(meta.parentRunId ? { parentRunId: meta.parentRunId } : {}),
    ...(meta.workspace ? { workspace: meta.workspace } : {}),
    timestamp: meta.timestamp,
    mode: meta.mode,
    effort: meta.effort,
    members: meta.members,
    question: meta.question ?? transcript.question,
    ...(meta.artifact ? { artifact: meta.artifact } : {}),
    ...(meta.artifactSource ? { artifactSource: meta.artifactSource } : {}),
    ...(meta.deadlineSec !== undefined ? { deadlineSec: meta.deadlineSec } : {}),
    ...(meta.skippedMembers?.length ? { skippedMembers: meta.skippedMembers } : {}),
    transcript,
  };
}

export type PatchSlice = { status: "known"; patch: string; via: "range" | "legacy" } | { status: "unknown" };

const MAX_LISTED_UNTRACKED = 20; // git-diff.ts caps the header's untracked list the same way

/** End offset of the prefix older captures wrote before the patch, rebuilt from the saved source, or null when it doesn't match literally. */
function legacyPrefixEnd(artifact: string, s: GitDiffSource, capped: boolean): number | null {
  const label = s.selector === "base" ? `base ${s.base}` : s.selector;
  const head = `Git diff (${label}, ${s.baseSha.slice(0, 7)}..${s.headSha.slice(0, 7)}, `;
  if (!artifact.startsWith(head)) return null;
  const re = /\d+ files, \+\d+\/-\d+\)/y;
  re.lastIndex = head.length;
  const m = re.exec(artifact);
  if (!m) return null;
  const u = s.omitted.untracked;
  const list = capped && u.length > MAX_LISTED_UNTRACKED ? `${u.slice(0, MAX_LISTED_UNTRACKED).join(", ")}, and ${u.length - MAX_LISTED_UNTRACKED} more` : u.join(", ");
  const om = [...(u.length ? [`untracked ${list}`] : []), ...(s.omitted.binary.length ? [`binary ${s.omitted.binary.join(", ")}`] : [])];
  const tail = `${s.paths.length ? `\nPaths: ${s.paths.join(", ")}` : ""}${om.length ? `\nOmitted: ${om.join("; ")}` : ""}\n\n`;
  const pos = head.length + m[0].length;
  return artifact.startsWith(tail, pos) ? pos + tail.length : null;
}

/** The Git patch of a git-diff record: the stored range if valid, else a legacy boundary that is unambiguous; otherwise unknown. Null when not a git-diff record. */
export function patchSliceOf(record: RunRecord): PatchSlice | null {
  const src = record.artifactSource;
  if (src?.kind !== "git-diff") return null;
  const unknown = { status: "unknown" } as const;
  const art = record.artifact;
  const r = src.patchRange;
  if (r !== undefined) { // present but null or malformed (hand-edited JSON) is unknown, never legacy
    if (art === undefined || !r || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 0 || r.start >= r.end || r.end > art.length) return unknown;
    const patch = art.slice(r.start, r.end);
    return isCompletePatch(patch) ? { status: "known", patch, via: "range" } : unknown;
  }
  if (src.contextFiles?.length || !art) return unknown;
  const offsets = new Set<number>();
  if (isCompletePatch(art)) offsets.add(0);
  for (const capped of [false, true]) {
    const end = legacyPrefixEnd(art, src, capped);
    if (end !== null && isCompletePatch(art.slice(end))) offsets.add(end);
  }
  if (offsets.size !== 1) return unknown;
  return { status: "known", patch: art.slice([...offsets][0]), via: "legacy" };
}

export type Coverage =
  | { status: "known"; files: CoverageFile[]; binary: string[]; untracked: string[] }
  | { status: "unknown"; untracked: string[]; recordedBinary: string[] };

/** Review coverage of a review/critique git-diff record, from the patch slice alone. Null for any other record. */
export function coverageOf(record: RunRecord): Coverage | null {
  const src = record.artifactSource;
  if ((record.mode !== "review" && record.mode !== "critique") || src?.kind !== "git-diff") return null;
  const slice = patchSliceOf(record);
  if (slice?.status !== "known") return { status: "unknown", untracked: src.omitted.untracked, recordedBinary: src.omitted.binary };
  return { status: "known", ...coverageFromPatch(slice.patch, record.transcript.findings), untracked: src.omitted.untracked };
}

/** The known patch slice, "" when coverage is unknown (recheck refuses those parents first); other records: the whole artifact. */
export function patchOf(record: RunRecord): string {
  const slice = patchSliceOf(record);
  if (!slice) return record.artifact ?? "";
  return slice.status === "known" ? slice.patch : "";
}

export const RECHECK_NOTE = "status is one model's judgement, not a test run";
export const NO_CALL_NOTE = "no model call; all findings settled as cant_tell";

function renderRecheckMarkdown(record: RunRecord, p: RecheckPayload): string {
  const usage = summarizeUsage(record.transcript);
  return [
    `# ${record.runId}`, ``,
    `- when: ${record.timestamp}`,
    `- mode: ${record.mode} · effort: ${record.effort}`,
    `- members: ${record.members.join(", ")}`,
    `- recheck of: ${record.parentRunId}`,
    `- base ${p.baseSha.slice(0, 7)} · HEAD ${p.headSha?.slice(0, 7) ?? "none"}`,
    ``, `## Question`, record.question, ``,
    `## Recheck`,
    ...p.rows.map((r) => `- #${r.id} ${r.status} ${r.path} — ${r.reason}${r.cite ? ` (cites ${r.cite.path}:${r.cite.line}: ${r.cite.text.trim()})` : ""}`),
    ...(p.calls === 0 ? [``, NO_CALL_NOTE] : []),
    ``, `_${RECHECK_NOTE}_`, ``,
    ...(usage.length ? [`## Usage`, ...usage.map((l) => `- ${l}`), ``] : []),
  ].join("\n");
}

export function renderRunMarkdown(record: RunRecord): string {
  if (record.kind === "recheck" && record.recheck) return renderRecheckMarkdown(record, record.recheck);
  const t = record.transcript;
  const lb = t.leaderboard.map((e) => `${e.memberId} (${e.points.toFixed(2)})`).join(" > ") || "(none)";
  const single = runOutcome(t) === "single_member_answer" ? t.singleMemberAnswer : undefined;
  const solo = runOutcome(t) === "solo_review" && t.soloReview;
  const decide = !single && !solo && t.verdictSections?.verdict !== undefined ? t.verdictSections : undefined;
  const section = (head: string, body?: string) => (body ? [``, `## ${head}`, body] : []);
  const lines: string[] = [
    `# ${record.runId}`,
    ``,
    `- when: ${record.timestamp}`,
    `- mode: ${record.mode} · effort: ${record.effort}`,
    ...quickLine(record),
    ...(t.rankingFallback ? [`- ranking: no valid ballots (unranked synthesis)`] : []),
    ...(single ? [`- outcome: single-member answer (no council verdict)`] : []),
    ...(solo ? [`- outcome: one-reviewer diff review (not a council verdict)`] : []),
    `- members: ${record.members.join(", ")}`,
    ...sourceLines(record.artifactSource),
    ...(record.parentRunId ? [`- follow-up of: ${record.parentRunId}`] : []),
    ``,
    `## Question`,
    record.question || "(none)",
    ``,
    ...(solo
      ? soloReviewLines(record, "## ")
      : single
        ? [`## Single-member answer (${single.memberId})`, single.text]
        : decide
          ? [`## Verdict`, decide.verdict!, ...section("Deciding constraint", decide.decidingConstraint), ...section("Evidence that would change it", decide.evidenceThatWouldChangeIt)]
          : [`## Verdict`, t.verdict ?? `(no verdict — ${t.error ?? "unknown"})`]),
  ];
  if (t.verdictSections?.contention) lines.push(``, `## Points of contention`, t.verdictSections.contention);
  if (t.verdictSections?.dissent) lines.push(``, `## Dissent`, t.verdictSections.dissent);
  if (t.evidenceAssessment) {
    const a = t.evidenceAssessment;
    lines.push(``, `## Evidence assessment`, a.ok ? `${a.status} (${a.reports.join(", ")})\n${a.rationale}` : `no assessment (${a.reason})`);
  }
  if (!solo && hasFindingsSection(record)) lines.push(``, `## Findings`, ...findingsBullets(t.findings, record));
  const warnings = [...(record.skippedMembers ?? []).map(skippedLine), ...stageFailures(t).map(failureLine), ...cutoffWarning(t)];
  if (warnings.length) lines.push(``, `## Run warnings`, ...warnings.map((w) => `- ${w}`));
  if (solo) lines.push(``);
  else lines.push(``, `## Leaderboard`, lb, ``);
  const usage = summarizeUsage(t);
  if (usage.length) lines.push(`## Usage`, ...usage.map((l) => `- ${l}`), ``);
  return lines.join("\n");
}

function cutoffWarning(t: Transcript): string[] {
  if (!t.cutoffMembers) return [];
  const notStarted = t.cutoffMembers.filter((id) => t.errors.some((e) => e.stage === "answer" && e.memberId === id && e.kind === "cancelled"));
  const cut = t.cutoffMembers.filter((id) => !notStarted.includes(id));
  return [`${[...(cut.length ? [`cut off: ${cut.join(", ")}`] : []), ...(notStarted.length ? [`not started: ${notStarted.join(", ")}`] : [])].join("; ")}`];
}

function quickLine(r: RunRecord): string[] {
  const bits = [...(r.transcript.quick ? ["quick pass"] : []), ...(r.deadlineSec !== undefined ? [`deadline: ${r.deadlineSec}s`] : [])];
  return bits.length ? [`- ${bits.join(" · ")}`] : [];
}

function sourceLines(s?: ArtifactSource): string[] {
  if (!s) return [];
  if (s.kind === "files") {
    return [`- artifact: files (${s.files.length})`, ...s.files.map((f) => `- file: ${JSON.stringify(f.path)} (${f.bytes} bytes, ${f.chars} chars)`)];
  }
  if (s.kind === "evidence") {
    return [
      `- artifact: evidence (${s.reports.length} reports)`,
      ...s.reports.map((r) => `- report ${r.id}: ${JSON.stringify(r.path)} (${r.bytes} bytes, ${r.chars} chars)`),
      `- prior snapshot: ${s.snapshot}`,
      ...(s.steering ? [`- steering: ${oneLine(s.steering)}`] : []),
    ];
  }
  const sel = s.selector === "base" ? `base ${s.base}` : s.selector;
  return [
    `- artifact: git diff (${sel}) ${s.baseSha.slice(0, 7)}..${s.headSha.slice(0, 7)}`,
    ...(s.paths.length ? [`- paths: ${s.paths.join(", ")}`] : []),
    ...(s.omitted.untracked.length ? [`- omitted untracked: ${s.omitted.untracked.map(mdPath).join(", ")}`] : []),
    ...(s.omitted.binary.length ? [`- omitted binary: ${s.omitted.binary.map(mdPath).join(", ")}`] : []),
    ...(s.contextFiles ?? []).map((f) => `- context file (reference only): ${mdPath(f.path)} (${f.bytes} bytes, ${f.chars} chars)`),
  ];
}

/** One finding as a single Markdown line (shared by the saved .md, the PR text and the CLI). */
export function findingLine(f: Finding): string {
  const range = f.endLine !== undefined ? `${f.line}-${f.endLine}` : `${f.line}`;
  return `**${f.severity}** \`${f.path}:${range}\`${f.side === "old" ? " (old line)" : ""} ${f.title} — ${f.fix ? f.impact.replace(/[.\s]+$/, "") : f.impact}${f.fix ? `; fix: ${f.fix}` : ""}`;
}

export function droppedNote(n: number): string {
  return `${n} dropped (not grounded in the diff)`;
}

/** Coverage lines shared by the PR text and the saved .md, all from `coverageOf`: which files got findings, and what was never sent. */
function coverageLines(record: RunRecord, fr?: FindingsResult): string[] {
  const cov = coverageOf(record);
  const src = record.artifactSource?.kind === "git-diff" ? record.artifactSource : undefined;
  const mixed = !!src?.contextFiles?.length;
  if (!cov) return [...(src ? omittedLine(mixed ? "Omitted from patch" : "Not reviewed", src.omitted.untracked, src.omitted.binary) : []), ...contextFilesLines(record)];
  if (cov.status === "unknown") {
    return [`**Coverage unknown — saved patch boundaries are unavailable.**`, ...omittedLine("Not reviewed (recorded)", cov.untracked, cov.recordedBinary), ...contextFilesLines(record)];
  }
  const out: string[] = [];
  if (cov.files.length) {
    if (!fr || fr.parseError) out.push(`**Files in diff (findings unavailable):** ${cov.files.map((f) => mdPath(f.path)).join(", ")}`);
    else {
      const label = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
      out.push(`**Files reviewed:** ` + cov.files.map((f) => `${mdPath(f.path)} (${f.findings ? label(f.findings, "finding") : "0 retained findings"}${f.dropped ? `; ${f.dropped} dropped` : ""})`).join(", "));
    }
  }
  return [...out, ...omittedLine(mixed ? "Omitted from patch" : "Not reviewed", cov.untracked, cov.binary), ...contextFilesLines(record)];
}

/** The untracked/binary names a capture left out, as one line of literal one-line names (or none). */
function omittedLine(label: string, untracked: string[], binary: string[]): string[] {
  const parts = [...(untracked.length ? [`untracked ${untracked.map(mdPath).join(", ")}`] : []), ...(binary.length ? [`binary ${binary.map(mdPath).join(", ")}`] : [])];
  return parts.length ? [`**${label}:** ${parts.join("; ")}`] : [];
}

/** Attached context files, shown as reference only (never as reviewed coverage). */
function contextFilesLines(record: RunRecord): string[] {
  const cf = record.artifactSource?.kind === "git-diff" ? record.artifactSource.contextFiles : undefined;
  return cf?.length ? [`**Supplemental context files (reference only):** ${cf.map((f) => mdPath(f.path)).join(", ")}`] : [];
}

export function soloLabel(memberId: string): string {
  return `Independent diff review · one reviewer (${memberId})`;
}

/** One-reviewer review body shared by the CLI text and the saved .md: label, prose, numbered findings, notices. */
export function soloReviewLines(record: RunRecord, labelPrefix = ""): string[] {
  const sr = record.transcript.soloReview;
  if (!sr) return [];
  const fr = record.transcript.findings;
  return [`${labelPrefix}${soloLabel(sr.memberId)}`, ``, sr.text, ...(hasFindingsSection(record) ? [``, `Findings`, ...findingsBullets(fr, record)] : [])];
}

/** Whether a record gets a Findings section: a recorded status, a stored result, or (legacy) a git-diff review/critique source. */
function hasFindingsSection(record: RunRecord): boolean {
  const t = record.transcript;
  return !!t.findingsResultStatus || !!t.findings || ((record.mode === "review" || record.mode === "critique") && record.artifactSource?.kind === "git-diff");
}

/** The findings section body shared by every surface: the status sentence (when the case needs one), then the numbered rows. */
export function findingsBodyLines(r?: FindingsResult): string[] {
  const sentence = findingsStatusSentence(r);
  const rows = r && !r.parseError ? r.items.map((f, i) => `- #${i + 1} ${findingLine(f)}`) : [];
  return [...(sentence ? [sentence] : []), ...(sentence && rows.length ? [``] : []), ...rows];
}

function findingsBullets(r: FindingsResult | undefined, record: RunRecord): string[] {
  const out = findingsBodyLines(r);
  const cov = coverageLines(record, r);
  if (cov.length) out.push(``, ...cov);
  return out;
}

/** Paste-ready PR comment: verdict, grounded findings by file, collapsed dissent, footer. */
export function renderPrMarkdown(record: RunRecord): string {
  const t = record.transcript;
  const verdict = t.verdict === null ? `(no verdict — ${t.error ?? "unknown"})` : parseVerdictSections(t.verdict).verdict; // contention/dissent go in <details>
  const sr = runOutcome(t) === "solo_review" ? t.soloReview : undefined;
  const decide = !sr && t.verdictSections?.verdict !== undefined ? t.verdictSections : undefined;
  const out: string[] = sr ? [soloLabel(sr.memberId), ``, sr.text] : decide ? [`## Council decision`, ``, decide.verdict!] : [`## Council review`, ``, verdict];
  if (decide?.decidingConstraint) out.push(``, `### Deciding constraint`, decide.decidingConstraint);
  if (decide?.evidenceThatWouldChangeIt) out.push(``, `### Evidence that would change it`, decide.evidenceThatWouldChangeIt);
  const fr = t.findings;
  if (hasFindingsSection(record)) {
    out.push(``, `### Findings`, ``);
    const sentence = findingsStatusSentence(fr);
    if (sentence) out.push(sentence);
    if (fr && !fr.parseError && fr.items.length) {
      if (sentence) out.push(``);
      for (const path of [...new Set(fr.items.map((f) => f.path))]) {
        out.push(`**${path}**`, ...fr.items.flatMap((f, i) => (f.path === path ? [`- #${i + 1} ${findingLine(f)}`] : [])), ``);
      }
      out.pop();
    }
  }
  const cov = coverageLines(record, fr);
  if (cov.length) out.push(``, ...cov);
  const sec = sr ? undefined : t.verdictSections;
  if (sec?.contention || sec?.dissent) {
    out.push(``, `<details><summary>Contention and dissent</summary>`, ``);
    if (sec.contention) out.push(`### Points of contention`, sec.contention, ``);
    if (sec.dissent) out.push(`### Dissent`, sec.dissent, ``);
    out.push(`</details>`);
  }
  if (sr) {
    const cut = cutoffWarning(t);
    if (cut.length) out.push(``, `_cutoff: ${cut[0]}_`);
    return [...out, ``, `<sub>reviewer: ${sr.memberId} (one reviewer, not a council) · run ${record.runId}</sub>`, ``].join("\n");
  }
  const warnings = prWarnings(record);
  if (warnings.length) out.push(``, `### Warnings`, ``, ...warnings.map((w) => `- ${w}`));
  out.push(``, `<sub>Contributors: ${contributors(record).join(", ")} · chair: ${t.chairmanId ?? "none"} · run ${record.runId}</sub>`, ``);
  return out.join("\n");
}

/** Provider text in one Markdown-safe line: whitespace collapsed, clipped to 120 chars, then escaped. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return escapeMd(flat.length > 120 ? `${flat.slice(0, 120)}…` : flat);
}

export function escapeMd(text: string): string {
  return text.replace(/[\\`*_[\]|#<>&~]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] ?? `\\${c}`);
}

/** A file name as literal Markdown on one line: specials escaped, control chars (newlines included) shown as escapes. */
function mdPath(path: string): string {
  const ctl = (c: string) => ({ "\n": "\\n", "\r": "\\r", "\t": "\\t" })[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  return escapeMd(path.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ctl));
}

function prWarnings(record: RunRecord): string[] {
  const t = record.transcript;
  const cut = new Set(t.cutoffMembers ?? []);
  return [
    ...(t.rankingFallback ? ["Unranked: no valid peer ballots, so the chair weighed the opening reviews without a ranking; debate was skipped."] : []),
    ...(record.skippedMembers ?? []).map((s) => skippedLine({ ...s, reason: oneLine(s.reason) })),
    ...t.errors.filter((e) => e.kind !== "cancelled" && !cut.has(e.memberId)).map((e) => `${e.memberId} failed in ${e.stage}: ${failureReason(e)}`),
    ...cutoffWarning(t),
  ];
}

/** A fixed reason from stage, kind and timeout window: member messages can carry raw provider output, so PR text never copies them. */
function failureReason(e: Transcript["errors"][number]): string {
  switch (e.kind) {
    case "timeout": return e.timeoutReason === "no-output" ? "timed out (no output)" : e.timeoutReason ? `timed out (${e.timeoutReason})` : "timed out";
    case "exit": return "exited with an error";
    case "empty": return e.stage === "chairman" ? "returned no verdict" : "returned no output";
    default: return e.stage === "rank" ? "returned no usable ballot" : "returned an unusable reply";
  }
}

/** Members whose answers reached the chair; legacy records: roster members with an answer, leaderboard order first. */
function contributors(record: RunRecord): string[] {
  const t = record.transcript;
  if (t.chairInputMemberIds) return t.chairInputMemberIds;
  const have = record.members.filter((id) => t.answers[id]?.trim());
  const ranked = t.leaderboard.map((e) => e.memberId).filter((id) => have.includes(id));
  return [...ranked, ...have.filter((id) => !ranked.includes(id))];
}
