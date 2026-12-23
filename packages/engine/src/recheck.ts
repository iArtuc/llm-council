import { DiffFile, DiffHunk, DiffLine, parseUnifiedDiff } from "./findings.js";
import { extractJson } from "./ranking.js";
import { patchOf, type RunRecord } from "./run-record.js";
import type { Finding } from "./types.js";

export const RECHECK_EVIDENCE_CAP = 24000;

export type PathState = "ok" | "reverted" | "removed" | "binary" | "untracked" | "non-regular" | "empty" | "ignored" | "unsafe";
export type RecheckStatus = "resolved" | "still_present" | "cant_tell";

export type Range = [number, number] | null;
export type RecheckReasonCode =
  | Exclude<PathState, "ok">
  | "original_hunk_missing" | "original_region_missing" | "original_region_ambiguous"
  | "current_region_unmatched" | "current_region_ambiguous" | "current_region_no_citation"
  | "reply_missing_row" | "reply_bad_status" | "reply_missing_reason" | "reply_missing_citation"
  | "reply_citation_outside_region" | "reply_quote_mismatch";

/** The matched change region of one finding: where it was in the saved patch and where it is now. */
export interface RecheckRegion {
  kind: "base_lines" | "base_gap" | "addition_content";
  basePath: string;
  original: { ref?: string; hunk: number; old: Range; new: Range };
  current: { ref?: string; hunk: number; old: Range; new: Range; nearby?: Array<{ old: Range; new: Range }> };
  baseLines?: [number, number];
  gapAfter?: number;
  /** The reviewed edit is gone: the current region is the original code, back in place (`hunk` is 0, no diff shows it). */
  undone?: true;
}

export interface RecheckRow {
  id: number;
  path: string;
  title: string;
  status: RecheckStatus;
  reason: string;
  reasonCode?: RecheckReasonCode;
  region?: RecheckRegion;
  cite?: { path: string; line: number; text: string };
}

/** What a recheck child record carries (the bounded evidence and the validated rows). */
export interface RecheckPayload {
  baseSha: string;
  headSha: string | null;
  ids: number[];
  evidence: string;
  rows: RecheckRow[];
  citationScope?: "matched_region_v1";
  calls?: 0 | 1;
}

/** The current patch (parsed) and the state the CLI found for each saved destination path. */
export interface RecheckCurrent { files: DiffFile[]; states: Record<string, PathState> }

export function selectFindings(spec: string, count: number): number[] | { error: string } {
  if (spec === "all") return Array.from({ length: count }, (_, i) => i + 1);
  const ids = [...new Set(spec.split(",").map(Number))].sort((a, b) => a - b);
  const bad = ids.find((n) => !Number.isInteger(n) || n < 1 || n > count);
  return bad === undefined ? ids : { error: `finding ${bad} does not exist (the review has ${count})` };
}

const SETTLED_REASON: Record<Exclude<PathState, "ok">, string> = {
  reverted: "change reverted; nothing left to check",
  removed: "path removed or moved",
  binary: "binary change; cannot check",
  untracked: "path is untracked; git cannot diff it",
  "non-regular": "not a regular file",
  empty: "no textual change to check",
  ignored: "path is now ignored by git; it is no longer an untracked addition",
  unsafe: "path is a symlink, in a nested repository or not a regular file; cannot check",
};

/** The saved destination path (and rename source) of each selected finding, from the parent's patch. */
export function findingTargets(parent: RunRecord, ids: number[], files: DiffFile[] = parseUnifiedDiff(patchOf(parent))): Array<{ id: number; finding: Finding; path: string; oldPath?: string; file?: DiffFile }> {
  const items = parent.transcript.findings?.items ?? [];
  return ids.map((id) => {
    const finding = items[id - 1];
    const file = files.find((x) => x.path === finding.path || x.oldPath === finding.path);
    return { id, finding, path: file?.path ?? finding.path, ...(file?.oldPath ? { oldPath: file.oldPath } : {}), file };
  });
}

const fmtLine = (l: DiffLine) =>
  l.new !== undefined && l.old === undefined ? `+${l.new}| ${l.text}` : l.new === undefined ? `-${l.old}| ${l.text}` : ` ${l.new}| ${l.text}`;

const RC_REASON: Record<Extract<RecheckReasonCode, `original_${string}` | `current_${string}`>, string> = {
  original_hunk_missing: "original hunk not found in the saved patch",
  original_region_missing: "finding does not identify a change region in the saved hunk",
  original_region_ambiguous: "finding matches multiple change regions in the saved patch",
  current_region_unmatched: "no matching change region in the current patch",
  current_region_ambiguous: "multiple matching change regions in the current patch",
  current_region_no_citation: "matched current region has no new-side lines to cite",
};

// ---- region matching (pure) ----
const isCtx = (l: DiffLine) => l.old !== undefined && l.new !== undefined;
const rangeOf = (lines: DiffLine[], side: "old" | "new"): Range => {
  let lo = Infinity, hi = -Infinity; // a loop, not Math.min(...spread): a huge slice must reach the evidence cap
  for (const l of lines) { const n = l[side]; if (n !== undefined) { if (n < lo) lo = n; if (n > hi) hi = n; } }
  return lo <= hi ? [lo, hi] : null;
};
type Footprint = { kind: "base_lines"; range: [number, number]; text: string[] } | { kind: "base_gap"; gapAfter: number };
interface Run { from: number; to: number; sFrom: number; sTo: number; fp: Footprint }
const runCache = new WeakMap<DiffHunk, Run[]>();
/** Edit runs of a hunk, with their pinned-base footprints, in one pass (cached per hunk, so shared across findings):
 *  maximal changed-line sequences; the slice adds up to three context lines each side, stopping at the next run. */
function runsOf(h: DiffHunk): Run[] {
  const hit = runCache.get(h);
  if (hit) return hit;
  const L = h.lines, runs: Run[] = [];
  let cursor = h.oldStart + (h.oldCount === 0 ? 1 : 0); // next base line
  for (let i = 0; i < L.length;) {
    if (isCtx(L[i])) { i++; cursor++; continue; }
    const gapAfter = cursor - 1, removed: DiffLine[] = [];
    let j = i;
    for (; j < L.length && !isCtx(L[j]); j++) if (L[j].new === undefined) { removed.push(L[j]); cursor++; }
    const fp: Footprint = removed.length
      ? { kind: "base_lines", range: [removed[0].old!, removed[removed.length - 1].old!], text: removed.map((l) => l.text) }
      : { kind: "base_gap", gapAfter };
    runs.push({ from: i, to: j, sFrom: i, sTo: j, fp });
    i = j;
  }
  runs.forEach((r, k) => {
    r.sFrom = Math.max(r.from - 3, k ? runs[k - 1].to : 0);
    r.sTo = Math.min(r.to + 3, k + 1 < runs.length ? runs[k + 1].from : L.length);
  });
  runCache.set(h, runs);
  return runs;
}
const sameFootprint = (a: Footprint, b: Footprint) =>
  a.kind === "base_lines" ? b.kind === "base_lines" && a.range[0] === b.range[0] && a.range[1] === b.range[1] && a.text.length === b.text.length && a.text.every((t, i) => t === b.text[i])
    : b.kind === "base_gap" && a.gapAfter === b.gapAfter;

/** One matched finding: its region record plus the saved and current slices (keyed so equal slices render once). */
interface Match {
  region: RecheckRegion;
  savedKey: string; saved: DiffLine[];
  curKey: string; slice: DiffLine[];
  nearby: DiffLine[][];
}
type Reject = { code: Extract<RecheckReasonCode, `original_${string}` | `current_${string}`> };

/** The saved hunks that hold every line the finding names. */
function savedHunks(savedFiles: DiffFile[], finding: Finding) {
  const side = finding.side, a = finding.line, b = finding.endLine ?? finding.line;
  const found: Array<{ f: DiffFile; fi: number; h: DiffHunk; hi: number }> = [];
  savedFiles.forEach((f, fi) => {
    if (f.path !== finding.path && f.oldPath !== finding.path) return;
    f.hunks.forEach((h, hi) => {
      let all = true;
      for (let n = a; n <= b && all; n++) all = h.lines.some((l) => l[side] === n);
      if (all) found.push({ f, fi, h, hi });
    });
  });
  return found;
}

/** Hunk line indexes of the finding, and the edit runs it touches. */
function touchedRuns(h: DiffHunk, finding: Finding) {
  const side = finding.side, a = finding.line, b = finding.endLine ?? finding.line;
  const inRange = h.lines.flatMap((l, i) => (l[side] !== undefined && l[side]! >= a && l[side]! <= b ? [i] : []));
  return { inRange, touched: runsOf(h).filter((r) => inRange.some((i) => i >= r.from && i < r.to)) };
}

/** The original code, now back where the finding's edit was. Undefined unless that is certain: one plain edit, its base lines and
 *  context unedited now, and no reviewed added line elsewhere in the patch (moved, not undone). That the edit is gone does not
 *  prove the problem is, so a model still judges these lines, next to the file's other current edits. */
function undoneRegion(savedFiles: DiffFile[], finding: Finding, curFiles: DiffFile[]): Match | undefined {
  const found = savedHunks(savedFiles, finding);
  if (found.length !== 1) return;
  const { f, fi, h, hi } = found[0];
  const cands = curFiles.filter((c) => c.path === f.path);
  if ([f, ...cands].some((c) => c.copy || c.fromDevNull || (c.oldPath ?? c.path) !== f.path)) return;
  const { inRange, touched } = touchedRuns(h, finding);
  const run = touched[0];
  if (touched.length !== 1 || !inRange.every((i) => i >= run.sFrom && i < run.sTo)) return;
  const saved = h.lines.slice(run.sFrom, run.sTo);
  const old = rangeOf(saved, "old");
  if (!old) return;
  const [lo, hiLine] = old;
  const now = cands.flatMap((c) => c.hunks.flatMap((x) => runsOf(x).map((r) => ({ fp: r.fp, lines: x.lines.slice(r.from, r.to) }))));
  if (now.some(({ fp }) => fp.kind === "base_lines" ? fp.range[0] <= hiLine && fp.range[1] >= lo : fp.gapAfter >= lo - 1 && fp.gapAfter <= hiLine)) return;
  const added = new Set(curFiles.flatMap((c) => c.hunks.flatMap((x) => x.lines.filter((l) => l.old === undefined).map((l) => l.text.trim()))));
  if (h.lines.slice(run.from, run.to).some((l) => l.old === undefined && l.text.trim() !== "" && added.has(l.text.trim()))) return;
  if (now.reduce((n, x) => n + x.lines.reduce((k, l) => k + l.text.length, 0), 0) > UNDONE_CONTEXT_CAP) return;
  let shift = 0; // base line -> current line: what the edits above added and removed
  for (const { fp, lines } of now) {
    if ((fp.kind === "base_lines" ? fp.range[0] : fp.gapAfter) >= lo) continue;
    for (const l of lines) shift += l.old === undefined ? 1 : l.new === undefined ? -1 : 0;
  }
  const slice = saved.flatMap((l) => (l.old === undefined ? [] : [{ ...l, new: l.old + shift }]));
  const region: RecheckRegion = {
    kind: run.fp.kind, basePath: f.path, undone: true,
    original: { hunk: hi + 1, old, new: rangeOf(saved, "new") },
    current: { hunk: 0, old, new: rangeOf(slice, "new") },
    ...(run.fp.kind === "base_lines" ? { baseLines: run.fp.range } : { gapAfter: run.fp.gapAfter }),
  };
  return { region, savedKey: `${fi}:${hi}:${run.sFrom}`, saved, curKey: `undone:${fi}:${hi}:${run.sFrom}`, slice, nearby: now.map((x) => x.lines) };
}
/** Other edits sent along with an undone change; over it the finding stays cant_tell rather than filling the evidence cap. */
const UNDONE_CONTEXT_CAP = 4000;

function matchRegion(savedFiles: DiffFile[], finding: Finding, curFiles: DiffFile[]): Match | Reject {
  const side = finding.side, a = finding.line, b = finding.endLine ?? finding.line;
  const found = savedHunks(savedFiles, finding);
  if (!found.length) return { code: "original_hunk_missing" };
  if (found.length > 1) return { code: "original_region_ambiguous" };
  const { f: sf, fi, h: sh, hi } = found[0];
  if (sf.copy) return { code: "original_region_missing" };
  const basePath = sf.oldPath ?? sf.path;
  const cands = curFiles.filter((c) => !c.copy && c.path === sf.path && (c.oldPath ?? c.path) === basePath);
  if (sf.fromDevNull) return side === "new" ? matchAddition(fi, sh, hi, a, b, cands.filter((c) => c.fromDevNull), basePath, curFiles) : { code: "original_region_missing" };

  // Which run does the finding name?
  const runs = runsOf(sh);
  const { inRange, touched } = touchedRuns(sh, finding);
  const holds = (r: Run) => inRange.every((i) => i >= r.sFrom && i < r.sTo);
  let run: Run | undefined;
  if (touched.length > 1) return { code: "original_region_ambiguous" };
  if (touched.length === 1) run = holds(touched[0]) ? touched[0] : undefined;
  else {
    const hs = runs.filter(holds);
    if (hs.length > 1) return { code: "original_region_ambiguous" };
    run = hs[0];
  }
  if (!run) return { code: "original_region_missing" };

  const fp = run.fp;
  const saved = sh.lines.slice(run.sFrom, run.sTo);
  const oldText = new Map(saved.flatMap((l) => (l.old === undefined ? [] : [[l.old, l.text] as const])));
  const hits: Array<{ ci: number; h: DiffHunk; hi: number; r: Run }> = [];
  cands.forEach((c) => c.hunks.forEach((h, hi) => runsOf(h).forEach((r) => {
    if (!sameFootprint(fp, r.fp)) return;
    if (h.lines.slice(r.sFrom, r.sTo).some((l) => l.old !== undefined && oldText.has(l.old) && oldText.get(l.old) !== l.text)) return;
    hits.push({ ci: curFiles.indexOf(c), h, hi, r });
  })));
  if (!hits.length) return { code: "current_region_unmatched" };
  if (hits.length > 1) return { code: "current_region_ambiguous" };
  const { ci, h, hi: chi, r } = hits[0];
  const slice = h.lines.slice(r.sFrom, r.sTo);
  if (!slice.some((l) => l.new !== undefined)) return { code: "current_region_no_citation" };
  const near = runsOf(h).filter((o) => o !== r && ((o.from >= r.sTo && o.from - r.sTo <= 3) || (o.to <= r.sFrom && r.sFrom - o.to <= 3)));
  const nearby = near.map((o) => h.lines.slice(o.from, o.to));
  const region: RecheckRegion = {
    kind: fp.kind, basePath,
    original: { hunk: hi + 1, old: rangeOf(saved, "old"), new: rangeOf(saved, "new") },
    current: { hunk: chi + 1, old: rangeOf(slice, "old"), new: rangeOf(slice, "new"), ...(nearby.length ? { nearby: nearby.map((n) => ({ old: rangeOf(n, "old"), new: rangeOf(n, "new") })) } : {}) },
    ...(fp.kind === "base_lines" ? { baseLines: fp.range } : { gapAfter: fp.gapAfter }),
  };
  return { region, savedKey: `${fi}:${hi}:${run.sFrom}`, saved, curKey: `${ci}:${chi}:${r.sFrom}`, slice, nearby };
}

/** An addition against an absent base: no base lines to anchor on, so the finding's own lines (or their neighbours) are. */
function matchAddition(fi: number, sh: DiffHunk, hi: number, a: number, b: number, cands: DiffFile[], basePath: string, curFiles: DiffFile[]): Match | Reject {
  const S = sh.lines.map((l) => l.text);
  const from = sh.lines.findIndex((l) => l.new === a), to = sh.lines.findIndex((l) => l.new === b);
  if (from < 0 || to < from) return { code: "original_region_missing" };
  const saved = sh.lines.slice(from, to + 1);
  type Hit = { h: DiffHunk; s: number; e: number } | "amb" | "saved-amb" | null;
  const tryFile = (c: DiffFile): Hit => {
    const h = c.hunks[0];
    if (c.hunks.length !== 1 || !h) return null;
    const L = h.lines.map((l) => l.text);
    if (L.length === S.length && L.every((t, i) => t === S[i])) return { h, s: Math.max(0, from - 1), e: Math.min(L.length - 1, to + 1) };
    const before = from > 0 ? S[from - 1] : null, after = to < S.length - 1 ? S[to + 1] : null;
    if (before === null && after === null) return null;
    // Only zero, one or several matter: keep the first position, stop at the second.
    const idx = (t: string): number | "many" | null => { const i = L.indexOf(t); return i < 0 ? null : L.indexOf(t, i + 1) >= 0 ? "many" : i; };
    let s = 0, e = L.length - 1, rep = false;
    for (const [t, isBefore] of [[before, true], [after, false]] as const) {
      if (t === null) continue;
      if (!t.trim()) return null;
      const at = idx(t);
      if (at === "many") rep = true;
      if (at === null || at === "many") return rep ? "amb" : null;
      if (isBefore) s = at; else e = at;
    }
    if (before !== null && after !== null ? e <= s : e < s) return null; // two real anchors need distinct positions
    const savedSpan = (after === null ? S.length - 1 : to + 1) - (before === null ? 0 : from - 1) + 1;
    if (e - s + 1 > savedSpan + 6) return null;
    // A line the saved file held twice does not say which copy is left now.
    return [before, after].some((t) => t !== null && S.indexOf(t) !== S.lastIndexOf(t)) ? "saved-amb" : { h, s, e };
  };
  const hits: Array<{ ci: number; h: DiffHunk; s: number; e: number }> = [];
  let amb = false, savedAmb = false;
  for (const c of cands) {
    const r = tryFile(c);
    if (r === "amb") amb = true; else if (r === "saved-amb") savedAmb = true; else if (r) hits.push({ ...r, ci: curFiles.indexOf(c) });
  }
  if (amb || hits.length > 1) return { code: "current_region_ambiguous" };
  if (savedAmb) return { code: "original_region_ambiguous" };
  if (!hits.length) return { code: "current_region_unmatched" };
  const { ci, h, s, e } = hits[0];
  const slice = h.lines.slice(s, e + 1);
  const region: RecheckRegion = {
    kind: "addition_content", basePath,
    original: { hunk: hi + 1, old: null, new: rangeOf(saved, "new") },
    current: { hunk: 1, old: null, new: rangeOf(slice, "new") },
  };
  return { region, savedKey: `${fi}:${hi}:a${from}-${to}`, saved, curKey: `${ci}:0:a${s}-${e}`, slice, nearby: [] };
}

export interface RecheckPending { id: number; path: string; title: string; region: RecheckRegion; slice: DiffLine[] }

export interface RecheckEvidence {
  text: string;
  chars: number;
  settled: RecheckRow[];
  pending: RecheckPending[];
  overCap: boolean;
}

export function buildRecheckEvidence(parent: RunRecord, ids: number[], current: RecheckCurrent): RecheckEvidence {
  const settled: RecheckRow[] = [];
  const pending: RecheckPending[] = [];
  const savedFiles = parseUnifiedDiff(patchOf(parent)); // once per build, not per finding
  const H = new Map<string, { ref: string; path: string; lines: DiffLine[] }>();
  const C = new Map<string, { ref: string; path: string; lines: DiffLine[]; nearby: DiffLine[][] }>();
  const blocks: string[] = [];
  for (const t of findingTargets(parent, ids, savedFiles)) {
    const row = (reason: string, reasonCode: RecheckReasonCode): RecheckRow => ({ id: t.id, path: t.path, title: t.finding.title, status: "cant_tell", reason, reasonCode });
    const state = Object.hasOwn(current.states, t.path) ? current.states[t.path] : "removed";
    let m: Match | Reject | undefined;
    if (state === "reverted") m = undoneRegion(savedFiles, t.finding, current.files);
    if (!m) {
      if (state !== "ok") { settled.push(row(SETTLED_REASON[state], state)); continue; }
      const curFiles = current.files.filter((f) => f.path === t.path);
      if (!curFiles.some((f) => f.hunks.length)) { settled.push(row(SETTLED_REASON.empty, "empty")); continue; }
      m = matchRegion(savedFiles, t.finding, current.files);
      if ("code" in m && m.code === "current_region_unmatched") m = undoneRegion(savedFiles, t.finding, current.files) ?? m;
    }
    if ("code" in m) { settled.push(row(RC_REASON[m.code], m.code)); continue; }
    const h = H.get(m.savedKey) ?? { ref: `H${H.size + 1}`, path: t.path, lines: m.saved };
    H.set(m.savedKey, h);
    const c = C.get(m.curKey) ?? { ref: `C${C.size + 1}`, path: t.path, lines: m.slice, nearby: m.nearby };
    C.set(m.curKey, c);
    const region: RecheckRegion = { ...m.region, original: { ref: h.ref, ...m.region.original }, current: { ref: c.ref, ...m.region.current } };
    const f = t.finding;
    blocks.push([
      `### Finding #${t.id} — ${t.path} — ${f.severity} — ${f.title}`,
      `evidence: ${f.evidence}`, `impact: ${f.impact}`,
      `reported at: ${f.side} line ${f.line}${f.endLine !== undefined ? `-${f.endLine}` : ""} (original region ${h.ref}; current region ${c.ref})`,
      ...(m.region.undone ? [`the reviewed edit was undone: ${c.ref} is the original code, back in place. Say whether the problem exists in that code; if it may now be elsewhere, answer cant_tell.`] : []),
    ].join("\n"));
    pending.push({ id: t.id, path: t.path, title: f.title, region, slice: m.slice });
  }
  const text = pending.length
    ? [
      "## Findings to recheck", blocks.join("\n\n"),
      "## Original regions (as reviewed; numbers are old-side/new-side lines of that patch)",
      [...H.values()].map((x) => `### ${x.ref} (${x.path})\n${x.lines.map(fmtLine).join("\n")}`).join("\n\n"),
      "## Current regions (base to current worktree; `+N|` added and ` N|` context lines of these regions are citable)",
      [...C.values()].map((x) => [`### ${x.ref} (${x.path})`, x.lines.map(fmtLine).join("\n"), ...x.nearby.map((n) => `(context, not citable)\n${n.map(fmtLine).join("\n")}`)].join("\n")).join("\n\n"),
    ].join("\n\n")
    : "";
  return { text, chars: text.length, settled, pending, overCap: text.length > RECHECK_EVIDENCE_CAP };
}

export function recheckPrompt(evidence: RecheckEvidence): string {
  const ids = evidence.pending.map((p) => p.id).join(", ");
  return [
    "You are rechecking earlier code-review findings against the current state of the code.",
    "For each finding below, decide whether the problem it describes is still present in the current patch.",
    "Do not look for new issues and do not judge anything that is not listed.",
    "",
    evidence.text,
    "",
    `Answer with JSON only, exactly this shape, one result for each of the finding ids ${ids}:`,
    '{"results":[{"id":<finding number>,"status":"resolved"|"still_present"|"cant_tell","reason":"<one short sentence>","line":<line number>,"quote":"<text of that line>"}]}',
    '- "resolved": the problem is fixed. "still_present": the problem remains. "cant_tell": the patch does not show enough.',
    "- For resolved and still_present, `line` is required: cite one numbered new-side line (a `+N|` or ` N|` line, N is the number) of that finding's current patch that shows your answer, and put that line's text (after the `|`) in `quote`.",
    "Cite a numbered new-side line (+N| or N|) from the current region Cn named for that finding. Put its line number in line and its text in quote.",
    "- Never cite a `-` line or a line of another path's patch. Use null for `line` and `quote` with cant_tell.",
  ].join("\n");
}

export function recheckSchema(ids: number[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "integer", enum: ids },
            status: { type: "string", enum: ["resolved", "still_present", "cant_tell"] },
            reason: { type: "string" },
            line: { type: ["integer", "null"] },
            quote: { type: ["string", "null"] },
          },
          required: ["id", "status", "reason", "line", "quote"],
          additionalProperties: false,
        },
      },
    },
    required: ["results"],
    additionalProperties: false,
  };
}

const STATUSES: readonly unknown[] = ["resolved", "still_present", "cant_tell"];

/** Check the model's reply against the pending rows. A bad envelope fails; a bad row becomes cant_tell. */
export function validateRecheckReply(
  raw: string, pending: RecheckPending[],
): { rows: RecheckRow[]; replyErrors: string[] } | { error: string } {
  let obj: any;
  try { obj = extractJson(raw); } catch { return { error: "reply is not valid JSON" }; }
  if (!Array.isArray(obj?.results)) return { error: "reply has no results array" };
  const byId = new Map<number, any>();
  for (const r of obj.results) {
    const id = r?.id;
    if (!pending.some((p) => p.id === id)) return { error: `unexpected result id ${JSON.stringify(id)}` };
    if (byId.has(id)) return { error: `duplicate result id ${id}` };
    byId.set(id, r);
  }
  const replyErrors: string[] = [];
  const rows = pending.map((p): RecheckRow => {
    const r = byId.get(p.id);
    const down = (reasonCode: RecheckReasonCode, why: string): RecheckRow => {
      replyErrors.push(`#${p.id}: ${why}`);
      return { id: p.id, path: p.path, title: p.title, status: "cant_tell", reason: why, reasonCode, region: p.region };
    };
    if (!r) return down("reply_missing_row", "no row in the reply");
    if (!STATUSES.includes(r.status)) return down("reply_bad_status", "bad status in the reply");
    if (typeof r.reason !== "string" || !r.reason.trim()) return down("reply_missing_reason", "no reason in the reply");
    const base = { id: p.id, path: p.path, title: p.title, status: r.status as RecheckStatus, reason: r.reason.trim(), region: p.region };
    if (r.status === "cant_tell") return base;
    if (!Number.isInteger(r.line) || r.line < 1) return down("reply_missing_citation", `${r.status} without a citation of a new-side line of ${p.path}`);
    const hit = p.slice.find((l) => l.new === r.line);
    if (!hit) return down("reply_citation_outside_region", `${r.status} cites line ${r.line} outside the matched current region of ${p.path}`);
    // The quote disambiguates the number: a removed line's old number can equal a new-side line's. Whitespace is
    // significant (an indentation-only change); only the evidence's own `+N| ` prefix and a line end are dropped.
    const eol = (t: string) => t.replace(/\r?\n?$/, "");
    const q = typeof r.quote === "string" ? eol(r.quote).replace(new RegExp(`^[+ ]?${r.line}\\|`), "") : undefined;
    const reads = (t: string) => q === eol(t) || q === ` ${eol(t)}`;
    if (!reads(hit.text) || p.slice.some((l) => l.new === undefined && l.text !== hit.text && reads(l.text))) {
      return down("reply_quote_mismatch", `${r.status} cites line ${r.line} but the quote does not match that line of ${p.path}`);
    }
    return { ...base, cite: { path: p.path, line: r.line, text: hit.text } };
  });
  return { rows, replyErrors };
}
