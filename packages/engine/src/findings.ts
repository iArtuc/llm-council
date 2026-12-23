import { Finding, FindingsResult, FindingsResultStatus } from "./types.js";

export interface DiffLine { old?: number; new?: number; text: string }
export interface DiffHunk { lines: DiffLine[]; oldStart: number; oldCount: number; newStart: number; newCount: number }
export interface DiffFile { path: string; oldPath?: string; hunks: DiffHunk[]; copy?: true; fromDevNull?: true; toDevNull?: true }

/** Undo git's C-style path quoting ("caf\303\251.ts"); unquoted input is returned as is. */
export function unquoteGitPath(s: string): string {
  if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return s;
  const bytes: number[] = [];
  const chars = Array.from(s.slice(1, -1)); // code points, so a raw emoji isn't split
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, "\\": 92 };
  const enc = new TextEncoder();
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c !== "\\") { bytes.push(...enc.encode(c)); continue; }
    const n = chars[i + 1] ?? "";
    if (/[0-7]/.test(n)) { bytes.push(parseInt(chars.slice(i + 1, i + 4).join(""), 8)); i += 3; }
    else { bytes.push(esc[n] ?? n.charCodeAt(0)); i += 1; }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
const unprefix = (s: string) => unquoteGitPath(s.startsWith('"') ? s : s.replace(/\t.*$/, ""));
const Q = String.raw`"(?:[^"\\]|\\.)*"`;
const QUOTED_HEADER = new RegExp(`^(${Q}|a/.*) (${Q}|b/.*)$`, "s");

/** Old and new path of a `diff --git ` header (after the prefix). Unquoted names may contain " b/": equal halves
 *  win (a non-rename); otherwise a greedy split, which the rename/copy lines or ---/+++ then correct. */
function headerPaths(rest: string): [string, string] | null {
  const q = rest.includes('"') ? rest.match(QUOTED_HEADER) : null;
  if (q && (q[1][0] === '"' || q[2][0] === '"')) {
    const a = unquoteGitPath(q[1]), b = unquoteGitPath(q[2]);
    return a.startsWith("a/") && b.startsWith("b/") ? [a.slice(2), b.slice(2)] : null;
  }
  const half = (rest.length - 1) / 2;
  const a = rest.slice(0, half), b = rest.slice(half + 1);
  if (rest[half] === " " && a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2)) return [a.slice(2), b.slice(2)];
  const m = rest.match(/^a\/(.*) b\/(.*)$/s);
  return m ? [m[1], m[2]] : null;
}

/** Parse a unified diff (git format) into files, hunks and numbered lines. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith("diff --git"));
  if (start < 0) return [];
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldN = 0, newN = 0, oldLeft = 0, newLeft = 0;
  for (const line of lines.slice(start)) {
    if (hunk && (oldLeft > 0 || newLeft > 0) && !line.startsWith("\\")) {
      const c = line[0];
      if (c === "+") hunk.lines.push({ new: newN++, text: line.slice(1) }), newLeft--;
      else if (c === "-") hunk.lines.push({ old: oldN++, text: line.slice(1) }), oldLeft--;
      else hunk.lines.push({ old: oldN++, new: newN++, text: line.slice(1) }), oldLeft--, newLeft--;
      continue;
    }
    if (line.startsWith("\\")) continue;
    if (line.startsWith("diff --git")) {
      const m = headerPaths(line.slice(11));
      file = { path: m ? m[1] : line.slice(11), hunks: [] };
      if (m && m[0] !== m[1]) file.oldPath = m[0];
      files.push(file);
      hunk = undefined;
    } else if (!file) {
      continue;
    } else if (!hunk && /^(rename|copy) from /.test(line)) {
      file.oldPath = unquoteGitPath(line.slice(line.indexOf(" from ") + 6));
      if (line.startsWith("copy")) file.copy = true;
    } else if (!hunk && /^(rename|copy) to /.test(line)) {
      file.path = unquoteGitPath(line.slice(line.indexOf(" to ") + 4));
      if (line.startsWith("copy")) file.copy = true;
    }
    else if (!hunk && line.startsWith("--- ")) {
      const p = unprefix(line.slice(4));
      if (p.startsWith("a/")) file.oldPath = p.slice(2);
      else if (p === "/dev/null") file.fromDevNull = true;
    } else if (!hunk && line.startsWith("+++ ")) {
      const p = unprefix(line.slice(4));
      if (p.startsWith("b/")) file.path = p.slice(2);
      else if (p === "/dev/null") { file.toDevNull = true; if (file.oldPath) file.path = file.oldPath; }
    } else {
      const h = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (h) {
        oldN = +h[1]; oldLeft = h[2] === undefined ? 1 : +h[2];
        newN = +h[3]; newLeft = h[4] === undefined ? 1 : +h[4];
        hunk = { lines: [], oldStart: oldN, oldCount: oldLeft, newStart: newN, newCount: newLeft };
        file.hunks.push(hunk);
      }
    }
  }
  // A deleted file's oldPath is its path; do not report it as a rename.
  for (const f of files) if (f.oldPath === f.path) delete f.oldPath;
  // A type change (file -> symlink) is two sections for one path: merge them.
  const merged: DiffFile[] = [];
  for (const f of files) {
    const prev = merged.find((x) => x.path === f.path && x.oldPath === f.oldPath);
    if (prev) { prev.hunks.push(...f.hunks); for (const k of ["copy", "fromDevNull", "toDevNull"] as const) if (f[k]) prev[k] = true; } else merged.push(f);
  }
  return merged;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const CHANGE_RE = /^(old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to )/;
/** `git diff --cached` during a merge: a notice between sections, not a file. */
const NOTICE = "* Unmerged path ";

/** True when `text` is exactly a Git patch: sections from `diff --git` headers (plus unmerged-path notices), only known
 *  header lines outside hunks, every hunk uses up its declared counts (same counting rules as parseUnifiedDiff), every
 *  section carries a hunk, a binary record or a metadata-only change, and nothing trails the final newline. */
export function isCompletePatch(text: string): boolean {
  const lines = text.split("\n");
  if (lines.pop() !== "") return false;
  let oldLeft = 0, newLeft = 0, binaryBody = false, sections = 0;
  let sec: { body: boolean; change: boolean; fileHeader: boolean } | undefined;
  const done = () => !sec || sec.body || (sec.change && !sec.fileHeader);
  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("\\")) continue;
      if (line[0] === "+") newLeft--;
      else if (line[0] === "-") oldLeft--;
      else { oldLeft--; newLeft--; }
      if (oldLeft < 0 || newLeft < 0) return false;
      continue;
    }
    const header = line.startsWith("diff --git ");
    if (header || line.startsWith(NOTICE)) {
      if (!done()) return false;
      sec = header ? { body: false, change: false, fileHeader: false } : undefined;
      if (header) sections++;
      binaryBody = false;
      continue;
    }
    if (!sec) return false;
    if (line.startsWith("\\")) continue;
    if (binaryBody) continue;
    if (line === "GIT binary patch" || /^Binary files .* differ$/s.test(line)) { sec.body = true; binaryBody = line === "GIT binary patch"; continue; }
    const h = line.match(HUNK_RE);
    if (h) { sec.body = true; oldLeft = h[2] === undefined ? 1 : +h[2]; newLeft = h[4] === undefined ? 1 : +h[4]; continue; }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) sec.fileHeader = true;
    else if (CHANGE_RE.test(line)) sec.change = true;
    else if (!line.startsWith("index ")) return false;
  }
  return sections > 0 && done() && oldLeft === 0 && newLeft === 0;
}

export interface PatchFile { path: string; oldPath?: string; adds: number; dels: number; binary: boolean; nonBinary: boolean; chars: number }

/** One entry per destination path of a patch (a type change's two sections merge); `chars` over all entries sum to
 *  `patch.length` less unmerged-path notices. Sections split at LF only, as Git writes them. */
export function patchFiles(patch: string): PatchFile[] {
  const byPath = new Map<string, PatchFile>();
  const sections: string[] = [];
  for (const line of patch.split(/(?<=\n)/)) {
    if (line.startsWith("diff --git ") || line.startsWith(NOTICE)) sections.push(line);
    else if (sections.length) sections[sections.length - 1] += line;
  }
  for (const section of sections.filter((c) => c.startsWith("diff --git "))) {
    const f = parseUnifiedDiff(section)[0];
    if (!f) continue;
    const raw = section.split("\n");
    const firstHunk = raw.findIndex((l) => l.startsWith("@@"));
    const binary = raw.slice(0, firstHunk < 0 ? undefined : firstHunk).some((l) => l.startsWith("Binary files ") || l.startsWith("GIT binary patch"));
    const lines = f.hunks.flatMap((h) => h.lines);
    const e = byPath.get(f.path) ?? { path: f.path, adds: 0, dels: 0, binary: false, nonBinary: false, chars: 0 };
    if (f.oldPath !== undefined && e.oldPath === undefined) e.oldPath = f.oldPath;
    e.adds += lines.filter((l) => l.new !== undefined && l.old === undefined).length;
    e.dels += lines.filter((l) => l.old !== undefined && l.new === undefined).length;
    if (binary) e.binary = true; else e.nonBinary = true;
    e.chars += section.length;
    byPath.set(f.path, e);
  }
  return [...byPath.values()];
}

export interface CoverageFile { path: string; oldPaths: string[]; findings: number | null; dropped: number }
export interface PatchCoverage { files: CoverageFile[]; binary: string[] }

/** Per-file finding and drop counts for a patch; `findings` is null when none were parsed. */
export function coverageFromPatch(patch: string, findings?: FindingsResult): PatchCoverage {
  const entries = patchFiles(patch);
  const parsed = findings && !findings.parseError ? findings : undefined;
  return {
    files: entries.filter((e) => e.nonBinary).map((e) => {
      const oldPaths = e.oldPath !== undefined ? [e.oldPath] : [];
      const on = (x: unknown) => x === e.path || oldPaths.includes(x as string);
      return {
        path: e.path, oldPaths,
        findings: parsed ? parsed.items.filter((i) => on(i.path)).length : null,
        dropped: (findings?.dropped ?? []).filter((d) => (d.reason === "line not in diff" || d.reason === "evidence not found") && on((d.finding as { path?: unknown } | null)?.path)).length,
      };
    }),
    binary: entries.filter((e) => e.binary).map((e) => e.path),
  };
}

const SEVERITIES = ["blocker", "major", "minor", "nit"] as const;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const nonEmpty = (x: unknown): x is string => typeof x === "string" && x.trim() !== "";

type Dropped = FindingsResult["dropped"][number];

/** Check model-claimed findings against the diff; keep only grounded ones. */
export function validateFindings(raw: unknown, files: DiffFile[]): FindingsResult {
  const items: Finding[] = [];
  const dropped: Dropped[] = [];
  const drop = (finding: unknown, reason: Dropped["reason"]) => dropped.push({ finding, reason });
  const seen = new Set<string>();
  for (const r of Array.isArray(raw) ? raw : []) {
    const o = r as Record<string, unknown> | null;
    const ok =
      o && typeof o === "object" &&
      nonEmpty(o.path) && nonEmpty(o.title) && nonEmpty(o.evidence) && nonEmpty(o.impact) &&
      typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 &&
      (o.endLine === undefined || (typeof o.endLine === "number" && Number.isInteger(o.endLine))) &&
      (o.side === "new" || o.side === "old") &&
      (SEVERITIES as readonly unknown[]).includes(o.severity) &&
      (o.fix === undefined || typeof o.fix === "string");
    if (!ok) { drop(r, "bad shape"); continue; }
    const f = o as unknown as Finding;
    const file = files.find((x) => x.path === f.path || x.oldPath === f.path);
    if (!file) { drop(r, "unknown path"); continue; }
    const at = (h: DiffHunk, n: number) => h.lines.find((l) => l[f.side] === n);
    const hunk = files.filter((x) => x.path === f.path || x.oldPath === f.path).flatMap((x) => x.hunks).find((h) => at(h, f.line));
    if (!hunk) { drop(r, "line not in diff"); continue; }
    const ev = norm(f.evidence);
    let line = f.line;
    if (!norm(at(hunk, line)!.text).includes(ev)) {
      const near = hunk.lines
        .filter((l) => l[f.side] !== undefined && Math.abs(l[f.side]! - f.line) <= 3 && norm(l.text).includes(ev))
        .map((l) => l[f.side]!)
        .sort((a, b) => Math.abs(a - f.line) - Math.abs(b - f.line) || a - b);
      if (!near.length) { drop(r, "evidence not found"); continue; }
      line = near[0];
    }
    let endLine = f.endLine;
    if (endLine !== undefined) {
      endLine += line - f.line;
      if (endLine < line || !at(hunk, endLine)) { drop(r, "line not in diff"); continue; }
    }
    const key = `${f.path}\0${f.side}\0${line}\0${f.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      path: f.path, line, ...(endLine !== undefined ? { endLine } : {}), side: f.side, severity: f.severity,
      title: f.title, evidence: f.evidence, impact: f.impact, ...(f.fix !== undefined ? { fix: f.fix } : {}),
    });
  }
  const rank = (s: Finding["severity"]) => SEVERITIES.indexOf(s);
  items.sort((a, b) => rank(a.severity) - rank(b.severity) || a.path.localeCompare(b.path) || a.line - b.line);
  return { items, dropped };
}

const FENCE_RE = /^```json[^\n]*\n([\s\S]*?)(?:^```[ \t]*$|(?![\s\S]))/gm;

/** Split the chairman's reply into prose and the findings block: the last json fence, only when
 *  nothing but whitespace follows it and it opens as `{"findings":`. A quoted example elsewhere stays prose. */
export function extractFindings(raw: string): { prose: string; findings?: unknown[]; parseError?: string } {
  let hit: { start: number; end: number; body: string } | undefined;
  for (const m of raw.matchAll(FENCE_RE)) hit = { start: m.index!, end: m.index! + m[0].length, body: m[1] };
  if (hit && (raw.slice(hit.end).trim() !== "" || !/^\s*\{\s*"findings"\s*:/.test(hit.body))) hit = undefined;
  if (!hit) return { prose: raw, parseError: "no findings block" };
  const prose = (raw.slice(0, hit.start) + raw.slice(hit.end)).trimEnd();
  try {
    const parsed = JSON.parse(hit.body);
    if (!parsed || !Array.isArray(parsed.findings)) return { prose, parseError: "findings block has no findings array" };
    return { prose, findings: parsed.findings };
  } catch {
    return { prose, parseError: "findings block is not valid JSON" };
  }
}

/** One classification of a findings result; only parseError and the item/drop counts matter. */
export function classifyFindingsResult(r?: { items: unknown[]; dropped: unknown[]; parseError?: string }): FindingsResultStatus {
  if (!r || r.parseError) return "unavailable";
  if (r.items.length) return r.dropped.length ? "partially_rejected" : "retained";
  return r.dropped.length ? "all_rejected" : "empty";
}

/** The sentence that says which case a findings result is, or undefined when the numbered rows say it all. */
export function findingsStatusSentence(r?: { items: unknown[]; dropped: unknown[]; parseError?: string }): string | undefined {
  const n = r?.dropped.length ?? 0;
  const rejected = `Validation rejected ${n} proposed ${n === 1 ? "finding" : "findings"}.`;
  switch (classifyFindingsResult(r)) {
    case "empty": return "No findings reported for the captured patch.";
    case "partially_rejected": return rejected;
    case "all_rejected": return `No grounded findings were retained. ${rejected}`;
    case "unavailable": return r?.parseError ? `Findings unavailable (${r.parseError}).` : "Findings unavailable.";
    case "retained": return undefined;
  }
}
