import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { runOutcome } from "../outcome.js";
import { RunRecord, renderRunMarkdown } from "../run-record.js";
import { CouncilMode } from "../types.js";

const RUNID_RE = /^[A-Za-z0-9._-]+$/;

export function validateRunId(id: string): boolean {
  return typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && RUNID_RE.test(id) && !id.includes(sep) && !id.includes("/");
}

export function resolveCouncilHome(): string {
  return process.env.COUNCIL_HOME || join(homedir(), ".council");
}

function runsDir(): string {
  return join(resolveCouncilHome(), "runs");
}

function safePath(runId: string, ext: string): string {
  if (!validateRunId(runId)) throw new Error(`invalid runId: ${JSON.stringify(runId)}`);
  const dir = runsDir();
  const p = join(dir, `${runId}.${ext}`);
  if (!resolve(p).startsWith(resolve(dir) + sep)) throw new Error("path escapes runs directory");
  return p;
}

export interface RunSummary {
  runId: string;
  timestamp: string;
  mode: CouncilMode;
  question: string;
  verdictLine: string;
  parentRunId?: string;
  quick?: true;
  singleMember?: string;
  soloReviewer?: string;
}

export async function saveRun(record: RunRecord): Promise<{ jsonPath: string; mdPath: string }> {
  const jsonPath = safePath(record.runId, "json");
  const mdPath = safePath(record.runId, "md");
  await mkdir(runsDir(), { recursive: true, mode: 0o700 });
  await writeFile(jsonPath, JSON.stringify(record, null, 2), { flag: "wx", mode: 0o600 });
  try {
    await writeFile(mdPath, renderRunMarkdown(record), { flag: "wx", mode: 0o600 });
  } catch (e) {
    // Don't leave an orphaned .json (which would make this runId unsaveable via wx).
    await rm(jsonPath, { force: true }).catch(() => {});
    throw e;
  }
  return { jsonPath, mdPath };
}

function isValidRecord(o: unknown): o is RunRecord {
  const r = o as RunRecord;
  return !!r && typeof r === "object" && typeof r.runId === "string" && typeof r.timestamp === "string" && typeof r.mode === "string"
    && (r.kind !== "recheck" && r.recheck === undefined || isValidRecheck(r.recheck));
}

/** A recheck child's payload as summarizeRun and the markdown renderer read it. */
function isValidRecheck(p: unknown): boolean {
  const o = p as Record<string, any> | null;
  const str = (x: unknown) => typeof x === "string";
  return !!o && typeof o === "object" && str(o.baseSha) && (o.headSha === null || str(o.headSha)) && Array.isArray(o.rows)
    && o.rows.every((w: any) => !!w && typeof w === "object" && Number.isInteger(w.id) && str(w.path) && str(w.title) && str(w.status) && str(w.reason)
      && (w.cite === undefined || (!!w.cite && str(w.cite.path) && Number.isInteger(w.cite.line) && str(w.cite.text))));
}

export async function loadRun(runId: string): Promise<RunRecord | null> {
  const p = safePath(runId, "json");
  let raw: string;
  try {
    raw = await readFile(p, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isValidRecord(parsed) || parsed.runId !== runId) return null;
  return parsed;
}

/** Every valid saved record, one at a time in directory order. Unreadable files are skipped. */
async function* readRecords(): AsyncGenerator<RunRecord> {
  let files: string[];
  try {
    files = await readdir(runsDir());
  } catch (e: any) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const stem = f.slice(0, -5);
    if (!validateRunId(stem)) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(await readFile(join(runsDir(), f), "utf8"));
    } catch {
      continue;
    }
    if (!isValidRecord(rec) || rec.runId !== stem) continue;
    yield rec;
  }
}

/** Newest first; run-id descending on equal timestamps. */
function newestFirst(a: { timestamp: string; runId: string }, b: { timestamp: string; runId: string }): number {
  const ta = Date.parse(a.timestamp), tb = Date.parse(b.timestamp);
  const va = Number.isNaN(ta) ? -Infinity : ta, vb = Number.isNaN(tb) ? -Infinity : tb;
  return vb - va || b.runId.localeCompare(a.runId);
}

/** Summaries of the saved records that `match` accepts, newest first. Each record is matched
 *  as it is read and only its summary is kept, so a large history never sits in memory. */
export async function listRunSummaries(match: (rec: RunRecord) => boolean = () => true): Promise<RunSummary[]> {
  const out: RunSummary[] = [];
  for await (const rec of readRecords()) if (match(rec)) out.push(summarizeRun(rec));
  return out.sort(newestFirst);
}

export function summarizeRun(rec: RunRecord): RunSummary {
  const single = runOutcome({ verdict: rec.transcript?.verdict ?? null, outcome: rec.transcript?.outcome }) === "single_member_answer"
    ? rec.transcript?.singleMemberAnswer
    : undefined;
  const solo = rec.transcript?.outcome === "solo_review" ? rec.transcript.soloReview : undefined;
  const text = single ? single.text : solo ? solo.text : rec.transcript?.verdict;
  const n = (s: string) => rec.recheck?.rows.filter((r) => r.status === s).length ?? 0;
  // First non-empty, non-heading line — judgment verdicts open with a "## Verdict" header.
  const verdictLine = rec.kind === "recheck" && rec.recheck
    ? `recheck of ${rec.parentRunId}: ${n("resolved")} resolved · ${n("still_present")} still_present · ${n("cant_tell")} cant_tell`
    : (text ? text.split("\n").find((l) => l.trim() && !l.trim().startsWith("#")) ?? "" : "(no verdict)").slice(0, 100);
  return {
    runId: rec.runId, timestamp: rec.timestamp, mode: rec.mode,
    question: rec.question, verdictLine, ...(rec.parentRunId ? { parentRunId: rec.parentRunId } : {}),
    ...(rec.transcript?.quick ? { quick: true as const } : {}),
    ...(single ? { singleMember: single.memberId } : {}),
    ...(solo ? { soloReviewer: solo.memberId } : {}),
  };
}

export async function listRuns(limit?: number): Promise<RunSummary[]> {
  const summaries = await listRunSummaries();
  return typeof limit === "number" ? summaries.slice(0, limit) : summaries;
}

/** The newest saved record `match` accepts (default: any), keeping only the best candidate while reading. */
export async function latestRun(match: (rec: RunRecord) => boolean = () => true): Promise<RunRecord | null> {
  let best: RunRecord | null = null;
  for await (const rec of readRecords()) if (match(rec) && (!best || newestFirst(rec, best) < 0)) best = rec;
  return best;
}

/** Collision-resistant, filename-safe id: ISO timestamp (colons→dashes) + random suffix. */
export function makeRunId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  return `${ts}-${rand}`;
}

/** Save one eval run to COUNCIL_HOME/evals/<evalId>/{results.json,report.md}. */
export async function saveEval(evalId: string, results: unknown, report: string): Promise<{ dir: string }> {
  if (!validateRunId(evalId)) throw new Error(`invalid evalId: ${JSON.stringify(evalId)}`);
  const root = join(resolveCouncilHome(), "evals");
  const dir = join(root, evalId);
  if (!resolve(dir).startsWith(resolve(root) + sep)) throw new Error("path escapes evals directory");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "results.json"), JSON.stringify(results, null, 2), { flag: "wx", mode: 0o600 });
  await writeFile(join(dir, "report.md"), report, { flag: "wx", mode: 0o600 });
  return { dir };
}
