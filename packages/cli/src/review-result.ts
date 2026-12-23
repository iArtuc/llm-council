import { findingLine, findingsStatusSentence, type Coverage, type Finding, type FindingsResult } from "@council/engine";

export const MAX_RESULT_BYTES = 262_144;
const MAX_PROSE_BYTES = 8_192;
const MAX_WARNING_BYTES = 512;
const MAX_TITLE_BYTES = 512;
const MAX_FIELD_BYTES = 1_024;

export type SaveStatus = "saved" | "no_save" | "save_failed" | "cancelled";

export const RECOVERY: Record<SaveStatus, (runId: string) => string> = {
  saved: (id) => `Open the full review with \`council log ${id}\` using the MCP server's council history.`,
  no_save: () => "Saving was disabled. Keep this summary. To get more detail, run a new review with a narrower `paths` selection.",
  save_failed: () => "The review could not be saved. Keep this summary. To get more detail, fix the history location before rerunning or review a narrower `paths` selection.",
  cancelled: () => "The review was cancelled and not saved.",
};

export interface ToolResult { isError?: boolean; content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown> }

const bytes = (r: unknown) => Buffer.byteLength(JSON.stringify(r), "utf8");

/** Keep at most `max` UTF-8 bytes, cut at a code-point boundary. */
export function clipBytes(s: string, max: number): { text: string; omitted: number } {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return { text: s, omitted: 0 };
  let cut = max;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  return { text: buf.subarray(0, cut).toString("utf8"), omitted: buf.length - cut };
}

type Row = Finding & { id: number; clippedFields: string[] };

function clipRow(f: Finding, id: number): Row {
  const clippedFields: string[] = [];
  const c = (name: string, v: string, max: number) => {
    const r = clipBytes(v, max);
    if (r.omitted) clippedFields.push(name);
    return r.text;
  };
  const title = c("title", f.title, MAX_TITLE_BYTES);
  const evidence = c("evidence", f.evidence, MAX_FIELD_BYTES);
  const impact = c("impact", f.impact, MAX_FIELD_BYTES);
  const fix = f.fix === undefined ? undefined : c("fix", f.fix, MAX_FIELD_BYTES);
  return {
    id, path: f.path, side: f.side, line: f.line, ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    severity: f.severity, title, evidence, impact, ...(fix !== undefined ? { fix } : {}), clippedFields,
  };
}

/**
 * A `review_diff` run result at or under the cap is returned as is (same object); over it, a bounded summary
 * that keeps outcome, save state, coverage totals and as many findings (original ids) as fit.
 */
export function limitReviewResult(
  full: ToolResult,
  ctx: { findings: FindingsResult | undefined; coverage: Coverage; body: string; saveStatus: SaveStatus },
): ToolResult {
  if (bytes(full) <= MAX_RESULT_BYTES) return full;
  const s = full.structuredContent ?? {};
  const { findings, coverage, body, saveStatus } = ctx;
  const runId = String(s.runId);
  const recovery = RECOVERY[saveStatus](runId);
  const code = typeof s.code === "string" ? s.code : undefined;
  const prefix = code === "FAILED" || code === "NO_VERDICT" ? `${code}: ` : "";
  const prose = clipBytes(body, MAX_PROSE_BYTES);
  const grounded = !!findings && !findings.parseError;
  const all = grounded ? findings!.items.map((f, i) => clipRow(f, i + 1)) : [];
  const sentence = findingsStatusSentence(findings);
  const cov = coverage.status === "known"
    ? { status: "known", fileCount: coverage.files.length, omitted: { total: coverage.binary.length + coverage.untracked.length, binaryCount: coverage.binary.length, untrackedCount: coverage.untracked.length } }
    : { status: "unknown", fileCount: null, omitted: { total: null, binaryCount: null, untrackedCount: null } };
  const warningsAll = ((s.warnings as string[] | undefined) ?? [])
    .filter((w) => !w.startsWith("could not save run"))
    .map((w) => clipBytes(w, MAX_WARNING_BYTES).text);
  // Trimmable lists, dropped from the end in this order when the zero-row summary would overflow.
  const failures = [...((s.stageFailures as unknown[] | undefined) ?? [])];
  const warnings = warningsAll;
  const skipped = s.skippedMembers === undefined ? undefined : (s.skippedMembers as Array<{ reason?: unknown }>).map((m) =>
    typeof m.reason === "string" ? { ...m, reason: clipBytes(m.reason, MAX_WARNING_BYTES).text } : m);
  const paths = Array.isArray(s.paths) ? [...s.paths] : undefined;
  const covLine = cov.status === "known"
    ? `Coverage: ${cov.fileCount} files, ${cov.omitted.total} omitted (${cov.omitted.binaryCount} binary, ${cov.omitted.untrackedCount} untracked)`
    : "Coverage: unknown";

  const render = (rows: Row[], diagnosticsOmitted: number): ToolResult => {
    const truncation = {
      findingsTotal: all.length, findingsReturned: rows.length, findingsOmitted: all.length - rows.length,
      findingsClipped: rows.filter((r) => r.clippedFields.length).length, proseBytesOmitted: prose.omitted, diagnosticsOmitted,
    };
    const proseText = `${prose.omitted.toLocaleString("en-US")} bytes of review prose omitted.`;
    const countLine = grounded
      ? `Showing ${truncation.findingsReturned} of ${truncation.findingsTotal} grounded findings. ${truncation.findingsOmitted} omitted. ${truncation.findingsClipped} shown with clipped fields. ${proseText}`
      : `No grounded findings list. ${proseText}`;
    const text = [
      `${prefix}Partial review result`, `Outcome: ${s.outcome}`, `Run: ${runId}`, `Saved: ${saveStatus}. ${recovery}`, covLine,
      "", prose.text, ...(prose.omitted ? [`[... ${prose.omitted.toLocaleString("en-US")} bytes of review prose omitted]`] : []),
      "", "Findings", ...(sentence ? [sentence] : []),
      ...rows.map(rowText),
      ...(warnings.length ? ["", ...warnings] : []), "", countLine,
    ].join("\n");
    const pick = (k: string) => (s[k] !== undefined ? { [k]: s[k] } : {});
    const structuredContent: Record<string, unknown> = {
      outcome: s.outcome, runId, saved: saveStatus === "saved", saveStatus, recovery,
      verdict: typeof s.verdict === "string" ? prose.text : s.verdict ?? null, chairmanId: s.chairmanId ?? null,
      ...(s.soloReview ? { soloReview: { ...(s.soloReview as object), text: prose.text } } : {}),
      ...(s.singleMemberAnswer ? { singleMemberAnswer: { ...(s.singleMemberAnswer as object), text: prose.text } } : {}),
      ...(code ? { code, message: prose.text } : {}),
      ...pick("selector"), ...pick("base"), ...pick("baseSha"), ...pick("headSha"),
      ...(paths ? { paths } : pick("paths")), ...pick("policy"),
      ...pick("rankingFallback"), ...pick("chairInputMemberIds"), ...(skipped ? { skippedMembers: skipped } : {}),
      stageFailures: failures, warnings,
      findings: rows, findingsStatus: s.findingsStatus, findingsResultStatus: s.findingsResultStatus, droppedCount: s.droppedCount,
      coverage: cov, truncation,
    };
    return { ...(full.isError ? { isError: true } : {}), content: [{ type: "text", text }], structuredContent };
  };

  // Drop entries worth at least the overflow (an entry may show in text and structure), then re-measure.
  const lists = [failures, warnings, ...(skipped ? [skipped] : []), ...(paths ? [paths] : [])];
  let diag = 0;
  let base = bytes(render([], diag));
  while (base > MAX_RESULT_BYTES && lists.some((l) => l.length)) {
    let over = base - MAX_RESULT_BYTES;
    for (const l of lists) {
      while (l.length && over > 0) { over -= 2 * bytes(l.pop()) + 2; diag++; }
    }
    base = bytes(render([], diag));
  }

  // Each row is measured once: its escaped text line plus its structured entry, with slack for the counts' digits.
  const slack = 8 * String(all.length).length + 16;
  let room = MAX_RESULT_BYTES - base - slack;
  const rows: Row[] = [];
  for (const r of all) {
    const cost = bytes(rowText(r)) + bytes(r) + 1;
    if (cost <= room) { rows.push(r); room -= cost; }
  }
  let out = render(rows, diag);
  while (bytes(out) > MAX_RESULT_BYTES && rows.length) { rows.pop(); out = render(rows, diag); }
  return out;
}

const rowText = (r: Row) => `- #${r.id} ${findingLine(r)}${r.clippedFields.length ? ` (clipped: ${r.clippedFields.join(", ")})` : ""}`;
