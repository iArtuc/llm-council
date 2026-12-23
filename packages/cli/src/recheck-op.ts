import {
  ALL_MEMBERS, buildRecheckEvidence, buildRunRecord, DiffFile, findingTargets, LOCAL_ONLY_MEMBERS, loadRun, makeRunId, MemberError, MemberUsage,
  OllamaEndpoint, parseOllamaHost, patchSliceOf, recheckPrompt, recheckSchema, RecheckEvidence, RecheckPayload, RecheckRow,
  RECHECK_EVIDENCE_CAP, runMember, RunRecord, runOutcome, selectFindings, UsageEntry, validateRecheckReply, validateRunId, WorkspacePolicy,
} from "@council/engine";
import { captureRecheckAsync, GitDiffError } from "./git-diff.js";
import { preflight } from "./preflight.js";
import type { RunDeps } from "./run.js";

/** Shared by `council review --recheck` and MCP `recheck_diff`. Neither phase writes to stdout, stderr or the console. */
export type OpCode =
  | "INVALID_INPUT" | "POLICY_REFUSED" | "PARENT_NOT_FOUND" | "INVALID_PARENT" | "COVERAGE_UNKNOWN" | "CAPTURE_REFUSED" | "EVIDENCE_TOO_LARGE" | "FAILED";
/** `message` is safe for any client; `detail` is the CLI's fuller text (it may carry provider output). */
export interface OpError { code: OpCode; message: string; detail?: string }
export const isOpError = (x: unknown): x is OpError => typeof x === "object" && x !== null && "code" in x && "message" in x;

export interface Prepared {
  parent: RunRecord;
  baseSha: string;
  headSha: string | null;
  ids: number[];
  member: string;
  endpoint?: OllamaEndpoint;
  targets: ReturnType<typeof findingTargets>;
  evidence: RecheckEvidence;
  files: DiffFile[];
  /** Set when the evidence is over the cap: the message, and no run is possible. */
  overCap: string | null;
  parentLine: string | null;
  where: string;
}

export interface PrepareInput {
  workspace: string;
  policy: WorkspacePolicy | null;
  parentId: string;
  /** `"all"` or a comma list of 1-based finding ids. */
  spec: string;
  member?: string;
  /** Where git runs. */
  cwd: string;
  signal?: AbortSignal;
}

/** Everything up to the model call: parent checks, finding selection, member pick, capture, evidence. No doctor, readiness, roster or ask. */
export async function prepareRecheck(i: PrepareInput): Promise<Prepared | OpError> {
  const no = (code: OpCode, message: string): OpError => ({ code, message });
  const parent = validateRunId(i.parentId) ? await loadRun(i.parentId) : null;
  if (!parent) return no("PARENT_NOT_FOUND", `no such run: ${i.parentId}`);
  if (!parent.workspace) return no("PARENT_NOT_FOUND", "parent run has no workspace metadata; recheck only runs from its own workspace");
  if (parent.workspace !== i.workspace) return no("PARENT_NOT_FOUND", "parent run is from another workspace");
  if (parent.mode !== "review" && parent.mode !== "critique") return no("INVALID_PARENT", "parent run is not a review or critique");
  const src = parent.artifactSource;
  if (src?.kind !== "git-diff" || !parent.artifact) return no("INVALID_PARENT", "parent run is not a git diff review");
  if (patchSliceOf(parent)?.status !== "known") return no("COVERAGE_UNKNOWN", "parent run's review coverage is unknown (saved patch boundaries are unavailable); recheck needs the reviewed patch");
  const fr = parent.transcript?.findings; // a hand-edited record may lack either
  if (!fr || fr.parseError || !Array.isArray(fr.items) || fr.items.length === 0) return no("INVALID_PARENT", "parent run has no usable findings");
  const ids = selectFindings(i.spec, fr.items.length);
  if ("error" in ids) return no("INVALID_INPUT", ids.error);

  // Member: explicit, else the saved chair or solo reviewer (local-only: an eligible one, else local-qwen), else the first parent member.
  const localOnly = !!i.policy?.localOnly;
  let member: string;
  if (i.member !== undefined) {
    member = i.member;
    if (!ALL_MEMBERS.includes(member)) return no("INVALID_INPUT", `unknown member "${member}"; valid: ${ALL_MEMBERS.join(", ")}`);
    if (localOnly && !LOCAL_ONLY_MEMBERS.includes(member)) return no("POLICY_REFUSED", `Workspace policy is local-only: ${member} is not a local member`);
  } else {
    const chair = parent.transcript.chairmanId ?? parent.transcript.soloReview?.memberId; // a solo parent has no chair: prefer its reviewer
    const ok = (m: string | null | undefined): m is string => !!m && ALL_MEMBERS.includes(m) && (!localOnly || LOCAL_ONLY_MEMBERS.includes(m));
    const pick = ok(chair) ? chair : localOnly ? "local-qwen" : parent.members.find(ok);
    if (!pick) return no("FAILED", "none of the parent's members are available; pass --members <id>");
    member = pick;
  }
  let endpoint: OllamaEndpoint | undefined;
  if (localOnly) {
    try { endpoint = parseOllamaHost(process.env.OLLAMA_HOST); }
    catch (e) { return no("POLICY_REFUSED", `Workspace policy could not verify local Ollama (${(e as Error).message})`); }
  }
  const parentLine = runOutcome(parent.transcript) === "solo_review" && parent.transcript.soloReview
    ? `parent: one-reviewer review by ${parent.transcript.soloReview.memberId}` : null;
  const where = endpoint ? `local Ollama at ${endpoint.host}:${endpoint.port}` : member.startsWith("local-") ? "local Ollama" : "subscription CLI";

  // Current evidence from the parent's pinned base.
  const targets = findingTargets(parent, ids);
  let cap;
  try {
    cap = await captureRecheckAsync(
      { baseSha: src.baseSha, paths: [...new Set(targets.map((t) => t.path))], renames: [...new Set(targets.flatMap((t) => (t.oldPath ? [t.oldPath] : [])))], ...(src.untrackedAdded ? { untrackedAdded: src.untrackedAdded } : {}) },
      i.cwd, i.workspace, i.signal,
    );
  } catch (e) {
    if (e instanceof GitDiffError) return no("CAPTURE_REFUSED", e.message);
    throw e;
  }
  const files = cap.files;
  const evidence = buildRecheckEvidence(parent, ids, { files, states: cap.states });
  const overCap = evidence.overCap ? `evidence is ${evidence.chars} chars; limit is ${RECHECK_EVIDENCE_CAP}; select fewer findings` : null;
  return { parent, baseSha: src.baseSha, headSha: cap.headSha, ids, member, ...(endpoint ? { endpoint } : {}), targets, evidence, files, overCap, parentLine, where };
}

export interface Executed { rows: RecheckRow[]; replyErrors: string[]; usage: UsageEntry[]; calls: 0 | 1 }

/** Readiness, then at most one low-effort call (none when every row settled from capture). `{ aborted: true }` when `signal` fired. */
export async function executeRecheck(
  p: Prepared, o: { signal: AbortSignal; deadlineAt: number; rosterCwd?: string; deps: Pick<RunDeps, "doctor" | "readiness" | "roster" | "localOllama"> },
): Promise<Executed | OpError | { aborted: true }> {
  const { signal } = o;
  const failed = (message: string, detail?: string): OpError | { aborted: true } =>
    signal.aborted ? { aborted: true } : { code: "FAILED", message, ...(detail ? { detail } : {}) };
  if (!p.evidence.pending.length) return { rows: [...p.evidence.settled].sort((a, b) => a.id - b.id), replyErrors: [], usage: [], calls: 0 };

  const pre = await preflight([p.member], p.endpoint, "low", signal, o.deps, o.rosterCwd).catch((e) => failed(`member unavailable: ${(e as Error).message}`));
  if ("aborted" in pre) return { aborted: true };
  if (isOpError(pre)) return pre;
  if ("error" in pre) return failed(`member unavailable: ${pre.error}`);
  const skipped = pre.skippedMembers[0];
  const member = pre.roster[0];
  if (signal.aborted) return { aborted: true };
  if (!member) {
    // A readiness line is council's own text; a failed CLI probe's reason is provider output, so the CLI alone sees it.
    const full = `member unavailable: ${p.member}${skipped && skipped.reason !== "unavailable" ? ` ${skipped.reason}` : ""}`;
    return pre.readiness.some((c) => c.memberId === p.member) ? failed(full) : failed(`member unavailable: ${p.member} (its CLI check failed)`, full);
  }
  if (Date.now() >= o.deadlineAt) return failed("deadline reached"); // readiness may end past the deadline before its timer fires

  // The caller's timer ends the call and names the deadline; this ceiling is only a backstop, so it must not win a photo finish.
  const hardCeilingMs = Math.max(1, o.deadlineAt - Date.now()) + 1000;
  const t0 = Date.now();
  let reported: MemberUsage = {};
  let raw: string;
  try {
    raw = await runMember(
      member, recheckPrompt(p.evidence), { hardCeilingMs }, undefined, signal,
      { jsonSchema: recheckSchema(p.evidence.pending.map((x) => x.id)), onUsage: (u) => { reported = { ...reported, ...u }; } },
    );
  } catch (e) {
    return e instanceof MemberError
      ? failed(`recheck failed: ${e.kind}`, `recheck failed: ${e.kind}: ${e.message}`)
      : failed(`recheck failed: ${(e as Error).message}`);
  }
  if (signal.aborted) return { aborted: true };
  const usage: UsageEntry[] = [{ stage: "chairman", memberId: p.member, ok: true, elapsedMs: Date.now() - t0, ...reported }];
  const checked = validateRecheckReply(raw, p.evidence.pending);
  // The reply goes to the CLI only (it is provider output): enough to see why it did not parse.
  if ("error" in checked) return failed(`recheck failed: ${checked.error}`, `recheck failed: ${checked.error}\nreply began:\n${raw.slice(0, 2000)}`);
  return { rows: [...p.evidence.settled, ...checked.rows].sort((a, b) => a.id - b.id), replyErrors: checked.replyErrors, usage, calls: 1 };
}

/** The one text row both surfaces print for a result. */
export const recheckRowLine = (r: RecheckRow): string =>
  `#${r.id} ${r.status} ${r.path} — ${r.title}: ${r.reason}${r.cite ? ` (cites ${r.cite.path}:${r.cite.line})` : ""}`;

/** The saved `kind: "recheck"` child. */
export function recheckChildRecord(p: Prepared, x: Executed, workspace: string) {
  const payload: RecheckPayload = { baseSha: p.baseSha, headSha: p.headSha, ids: p.ids, evidence: p.evidence.text, rows: x.rows, citationScope: "matched_region_v1", calls: x.calls };
  return {
    ...buildRunRecord(
      { runId: makeRunId(), question: `recheck ${p.ids.map((n) => `#${n}`).join(",")} of ${p.parent.runId}`, answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: null, verdict: null, errors: [], usage: x.usage },
      { timestamp: new Date().toISOString(), mode: p.parent.mode, effort: "low", members: [p.member], workspace, parentRunId: p.parent.runId },
    ),
    kind: "recheck" as const, recheck: payload,
  };
}
