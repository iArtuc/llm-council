import { createHash } from "node:crypto";
import {
  ChairmanSetting, CouncilMember, CouncilMode, DEFAULTS, defaultChairReserveSec, Effort, GitDiffSource, hygieneFromEnv,
  LOCAL_ONLY_MODELS, localModelTag, LocalCheck, MAX_ARTIFACT_CHARS, MEMBER_REGISTRY, MODE_DEFAULT_EFFORT, openingPrompt, OllamaEndpoint,
  parseOllamaCliHost, parseUnifiedDiff, PROMPT_TEMPLATE_VERSION, RANK_ARTIFACT_CLIP_CHARS, rankArtifactExcerpt, reviewCallBudget, ReviewCallBudget, ReviewShape,
  RoundsSetting, skippedLine, SkippedMember,
} from "@council/engine";
import { captureFilesAsync, CONTEXT_HEADING, FileCapture, FileCaptureError, formatFileOverflow } from "./file-capture.js";
import { captureDiffAsync, DiffCapture, formatOversize, GitDiffError } from "./git-diff.js";
import { preflight } from "./preflight.js";
import type { RunDeps } from "./run.js";

export const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;
const ENCODING_VERSION = 2;

export type BlockerCode = "POLICY_REFUSED" | "CAPTURE_REFUSED" | "DIFF_TOO_LARGE" | "NO_TEXT_HUNKS" | "CONFIG_INVALID" | "NO_USABLE_MEMBERS" | "DEADLINE";
export interface Blocker { code: BlockerCode; message: string }
export type Shape = ReviewShape;

export interface ReviewPlanInput {
  /** A workspace-policy refusal found before planning: reported as a blocked plan, not thrown. */
  policyError?: string;
  mode: "review" | "critique";
  selector: "worktree" | "staged" | "base";
  base?: string;
  paths: string[];
  /** Also review the named untracked `paths` as in-memory additions (worktree selector only). */
  includeUntracked?: boolean;
  /** Ordered `--context-file` / `contextFiles` args, resolved against `contextCwd`. */
  contextFiles: string[];
  contextCwd: string;
  /** Option name used in capture errors. */
  contextFlag: string;
  question: string;
  /** The members the caller asked for, before the workspace policy. */
  requestedMembers: string[];
  /** The members after the workspace policy (the caller applied it). */
  members: string[];
  policyDropped: string[];
  localEndpoint?: OllamaEndpoint;
  policy: { localOnly: boolean } | null;
  chairman: ChairmanSetting;
  effort?: Effort;
  quick: boolean;
  rounds: RoundsSetting;
  deadlineSec: number | null;
  chairReserve?: number;
  noSave: boolean;
  /** The policy-checked workspace top level: where the diff is captured and members start. */
  workspace: string;
  includePreviewText?: boolean;
  /** Tail of the oversize message (default: the CLI's `--path` advice). */
  scopeHint?: string;
  signal: AbortSignal;
  /** True when the caller's deadline timer (not a signal) fired: preparation then reports a DEADLINE blocker. */
  deadlineHit?: () => boolean;
  /** Awaited with the capture result (ready, or blocked once Git answered) before the size sketch and before preflight: lets a caller print its diagnostics from the one capture. */
  onCapture?: (capture: ReviewCapture) => void | Promise<void>;
}

/** What `captureReview` needs of a plan input. */
export type CaptureReviewInput = Pick<ReviewPlanInput, "workspace" | "selector" | "base" | "paths" | "includeUntracked" | "contextFiles" | "contextCwd" | "contextFlag" | "scopeHint">;

/** `diff` and `files` are what was captured so far (callers render summaries from them); `artifact` is set when it was framed. */
export type ReviewCapture =
  | { status: "ready"; artifact: string; artifactSource: GitDiffSource; findingsPatch: string; contextFiles: boolean; diff: DiffCapture; files?: FileCapture }
  | { status: "blocked"; code: "CAPTURE_REFUSED" | "DIFF_TOO_LARGE" | "NO_TEXT_HUNKS"; message: string; diff?: DiffCapture; files?: FileCapture; artifact?: string };

/** Units the framed attachments add to the diff: "\n" + heading + "\n" + frames. */
export const framedUnits = (files: FileCapture): number => CONTEXT_HEADING.length + 2 + files.chars;

type Size = { bytes: number; units: number };
type NSize = { bytes: number | null; units: number | null };
export type PlanDeps = Pick<RunDeps, "doctor" | "readiness" | "roster" | "localOllama">;

export interface ReviewPreview {
  schemaVersion: 1;
  status: "ready" | "blocked";
  fingerprint: string | null;
  blockers: Blocker[];
  mode: CouncilMode;
  workspace: string;
  dispatchDir: string;
  members: {
    requested: string[];
    policyExcluded: string[];
    skipped: SkippedMember[];
    readiness: LocalCheck[];
    effective: Array<{ id: string; adapter: string; model: string; effort: Effort | null }>;
  };
  policy: { active: boolean; localOnly: boolean };
  save: boolean;
  chair: { mode: "voted" | "fixed" | "none"; id: string | null; fallback: boolean };
  shape: Shape | null;
  rounds: RoundsSetting | null;
  deadlineSec: number | null;
  chairReserveSec: number | null;
  /** Worst-case model-call ceiling of the run; null while the plan is blocked. */
  callBudget: ReviewCallBudget | null;
  source: {
    selector: string; base: string | null; baseSha: string | null; headSha: string | null; paths: string[];
    omitted: { untracked: number; binary: number } | null;
    patchRange: { start: number; end: number } | null;
    patch: NSize;
    /** Opted-in (`--include-untracked`) plans only: the named untracked files added to the patch, with their sizes. */
    untrackedAdded?: Array<{ path: string; bytes: number }>;
  };
  attachments: Array<{ path: string; bytes: number | null; units: number | null }>;
  artifact: NSize & { limit: number };
  prompts: {
    steering: Size;
    opening: { kind: "opening" | "solo"; bytes: number; units: number; text?: string } | null;
    /** Rank excerpt units split by where they come from: Git's capture header, the patch range, and the attachments (with their framing). */
    stages: Array<{ stage: "answer" | "rank" | "rank_repair" | "debate" | "chairman"; artifact: "full" | "none" | { units: number; clipped: boolean; headerUnits: number; patchUnits: number; attachmentUnits: number } }>;
  };
}

export interface ReadyPlan {
  status: "ready";
  preview: ReviewPreview;
  fingerprint: string;
  mode: "review" | "critique";
  question: string;
  artifact: string;
  artifactSource: GitDiffSource;
  findingsPatch: string;
  contextFiles: boolean;
  roster: CouncilMember[];
  usable: string[];
  skippedMembers: SkippedMember[];
  solo: boolean;
  quick: boolean;
  effort: Effort;
  chairman: ChairmanSetting;
  rounds: RoundsSetting;
  noSave: boolean;
  deadlineSec: number | null;
  chairReserveSec: number | null;
  /** The exact object that was hashed into `fingerprint` (not part of the preview). */
  fingerprintInput: Record<string, unknown> & { v: number };
}
export interface BlockedPlan {
  status: "blocked"; preview: ReviewPreview; fingerprint: null; blockers: Blocker[];
  /** NO_USABLE_MEMBERS: the preflight's skipped members with their full, untruncated reasons (the preview's rows are shortened). */
  skipped?: SkippedMember[];
  /** NO_USABLE_MEMBERS from a failed private pin: the raw `Workspace policy could not verify local Ollama (...)` text. */
  pin?: string;
}
export type ReviewPlan = ReadyPlan | BlockedPlan;

/** CLI exit status of a blocked preview: 1 when no roster or the deadline, 2 for an input, capture or policy refusal. */
export const blockedExit = (p: BlockedPlan): number => (p.blockers.some((b) => b.code === "NO_USABLE_MEMBERS" || b.code === "DEADLINE") ? 1 : 2);

const size = (s: string): Size => ({ bytes: Buffer.byteLength(s), units: s.length });

/** Longest diagnostic (probe output, readiness reason) a preview row carries. */
export const DIAG_MAX = 200;
/** One short line of a diagnostic for a preview row; the plan itself keeps the full text. */
const diag = (s: string): string => {
  const t = s.replace(/[\s\x00-\x1f\x7f]+/g, " ").trim();
  return t.length > DIAG_MAX ? `${t.slice(0, DIAG_MAX - 1).replace(/[\ud800-\udbff]$/, "")}…` : t;
};
const noRoster = (skipped: SkippedMember[]): string => ["no working member CLIs", ...skipped.map(skippedLine)].join("\n");
const adapterOf = (id: string): string => (id.startsWith("local-") ? "ollama" : id === "gemini" ? "agy" : id);

/** Where an Ollama member's requests go: the private loopback endpoint, or the parsed ordinary OLLAMA_HOST. */
function localRouting(ep: OllamaEndpoint | undefined): string {
  if (ep) return `private:${ep.host}:${ep.port}`;
  try { return parseOllamaCliHost(process.env.OLLAMA_HOST).url; } catch { return "invalid"; }
}

function emptyPreview(i: ReviewPlanInput): ReviewPreview {
  return {
    schemaVersion: 1, status: "blocked", fingerprint: null, blockers: [], mode: i.mode, workspace: i.workspace, dispatchDir: i.workspace,
    members: { requested: [...new Set(i.requestedMembers)], policyExcluded: i.policyDropped, skipped: [], readiness: [], effective: [] },
    policy: { active: !!i.policy, localOnly: !!i.policy?.localOnly }, save: !i.noSave,
    chair: { mode: "none", id: null, fallback: false }, shape: null, rounds: null, deadlineSec: i.deadlineSec, chairReserveSec: null, callBudget: null,
    source: { selector: i.selector, base: i.base ?? null, baseSha: null, headSha: null, paths: i.paths, omitted: null, patchRange: null, patch: { bytes: null, units: null } },
    attachments: [], artifact: { bytes: null, units: null, limit: MAX_ARTIFACT_CHARS },
    prompts: { steering: size(i.question), opening: null, stages: [] },
  };
}

/** The one capture of a diff review: Git's diff and the ordered attachments, each read once, then the checks in order:
 *  capture errors, size limits, and at least one text hunk in Git's patch (attachment text never makes a hunkless patch
 *  reviewable). Returns ready or blocked, never renders anything; an abort rejects, also when a read failed after it. */
export async function captureReview(i: CaptureReviewInput, signal: AbortSignal): Promise<ReviewCapture> {
  let diff: DiffCapture;
  try { diff = await captureDiffAsync({ selector: i.selector, base: i.base, paths: i.paths, ...(i.includeUntracked ? { includeUntracked: true } : {}) }, i.workspace, { strict: true, workspace: i.workspace, signal }); }
  catch (e) {
    if (e instanceof GitDiffError && !signal.aborted) return { status: "blocked", code: "CAPTURE_REFUSED", message: e.message };
    throw e;
  }
  const attached = i.contextFiles.length > 0;
  let files: FileCapture | undefined;
  if (attached) {
    try { files = await captureFilesAsync(i.contextFiles, i.contextCwd, i.workspace, { signal }, i.contextFlag); }
    catch (e) {
      if (e instanceof FileCaptureError && !signal.aborted) return { status: "blocked", code: "CAPTURE_REFUSED", message: e.message, diff };
      throw e;
    }
  }
  const framed = files ? framedUnits(files) : 0;
  const tooLarge = (message: string): ReviewCapture => ({ status: "blocked", code: "DIFF_TOO_LARGE", message, diff, ...(files ? { files } : {}) });
  if (diff.overflow || diff.chars > MAX_ARTIFACT_CHARS) return tooLarge(formatOversize(diff, MAX_ARTIFACT_CHARS, i.scopeHint));
  const overFile = files?.overFile ? formatFileOverflow(files, MAX_ARTIFACT_CHARS, i.contextFlag) : undefined;
  if (overFile) return tooLarge(overFile);
  if (diff.chars + framed > MAX_ARTIFACT_CHARS) {
    return tooLarge(`diff and context files are ${diff.chars + framed} units combined (limit ${MAX_ARTIFACT_CHARS}: diff ${diff.chars}, context files ${framed})`);
  }
  const artifact = files ? `${diff.artifact}\n${CONTEXT_HEADING}\n${files.artifact}` : diff.artifact;
  const src = diff.source;
  // Git's patch only: the header's Omitted names are verbatim and could spell a hunk.
  const findingsPatch = artifact.slice(src.patchRange!.start, src.patchRange!.end);
  if (!parseUnifiedDiff(findingsPatch).some((f) => f.hunks.length)) {
    return { status: "blocked", code: "NO_TEXT_HUNKS", message: "the diff has no reviewable text hunks", diff, ...(files ? { files } : {}), artifact };
  }
  return { status: "ready", artifact, artifactSource: files ? { ...src, contextFiles: files.files } : src, findingsPatch, contextFiles: attached, diff, ...(files ? { files } : {}) };
}

/** Assembles everything a review run needs (capture, attachments, preflight, prompts) without any generation, and
 *  a fingerprint over it. Capture errors, size limits and an empty roster come back as a blocked plan; an abort rejects. */
export async function prepareReviewPlan(i: ReviewPlanInput, deps: PlanDeps): Promise<ReviewPlan> {
  try { return await prepare(i, deps); }
  catch (e) {
    if (i.signal.aborted && i.deadlineHit?.()) return block(emptyPreview(i), [{ code: "DEADLINE", message: `deadline reached after ${i.deadlineSec}s` }]);
    throw e;
  }
}

function block(preview: ReviewPreview, blockers: Blocker[]): BlockedPlan {
  return { status: "blocked", preview: { ...preview, status: "blocked", fingerprint: null, blockers }, fingerprint: null, blockers };
}

async function prepare(i: ReviewPlanInput, deps: PlanDeps): Promise<ReviewPlan> {
  const pv = emptyPreview(i);
  const stop = (code: BlockerCode, message: string) => block(pv, [{ code, message }]);
  if (i.policyError !== undefined) return stop("POLICY_REFUSED", i.policyError);

  const r = await captureReview(i, i.signal);
  await i.onCapture?.(r);
  const attached = i.contextFiles.length > 0;
  if (r.diff) {
    const { diff: cap } = r;
    const src = cap.source;
    Object.assign(pv.source, {
      baseSha: src.baseSha, headSha: src.headSha, omitted: { untracked: src.omitted.untracked.length, binary: src.omitted.binary.length },
      patchRange: src.patchRange ?? null, paths: src.paths,
      ...(src.includeUntracked ? { untrackedAdded: cap.additions ?? [] } : {}),
      patch: cap.overflow ? { bytes: null, units: null } : size(cap.artifact.slice(src.patchRange!.start, src.patchRange!.end)),
    });
    if (r.files) pv.attachments = r.files.rows.map((row) => ({ path: row.path, bytes: row.bytes, units: row.chars ?? null }));
    // Sizes known before the limit checks stay in a blocked preview: units unless Git overflowed or a file was
    // over its own limit (no count), bytes only while every body is still held.
    if (!attached || r.files) {
      if (!cap.overflow && !r.files?.overFile) {
        pv.artifact.units = cap.chars + (r.files ? framedUnits(r.files) : 0);
        if (!r.files || r.files.artifact) pv.artifact.bytes = Buffer.byteLength(cap.artifact) + (r.files ? Buffer.byteLength(`\n${CONTEXT_HEADING}\n${r.files.artifact}`) : 0);
      }
    }
  }
  if (r.status === "blocked") {
    if (r.artifact !== undefined) Object.assign(pv.artifact, size(r.artifact));
    return stop(r.code, r.message);
  }
  const { artifact, artifactSource, findingsPatch, contextFiles } = r;
  const src = artifactSource;
  Object.assign(pv.artifact, size(artifact));

  const effort: Effort = i.effort ?? (i.quick ? "low" : MODE_DEFAULT_EFFORT[i.mode]);
  const pf = await preflight(i.members, i.localEndpoint, effort, i.signal, deps, i.workspace);
  if ("aborted" in pf) { i.signal.throwIfAborted(); throw new Error("aborted"); }
  if ("error" in pf) {
    // A failed private pin leaves no usable roster; only a real refusal is POLICY_REFUSED.
    if (pf.pin) {
      pv.members.skipped = [...new Set(i.members)].map((memberId) => ({ memberId, reason: diag(pf.error) }));
      return { ...stop("NO_USABLE_MEMBERS", noRoster(pv.members.skipped)), pin: pf.error };
    }
    return stop(pf.config ? "CONFIG_INVALID" : "POLICY_REFUSED", pf.error);
  }
  pv.members.skipped = pf.skippedMembers.map((s) => ({ ...s, reason: diag(s.reason) }));
  pv.members.readiness = pf.readiness.map((c) => (c.reason === undefined ? c : { ...c, reason: diag(c.reason) }));
  if (pf.usable.length < 1) return { ...stop("NO_USABLE_MEMBERS", noRoster(pv.members.skipped)), skipped: pf.skippedMembers };

  const solo = pf.usable.length === 1;
  const { shape, rounds, callBudget } = reviewCallBudget({ memberIds: pf.usable, quick: i.quick, rounds: i.rounds })!;
  const chairReserveSec = shape === "quick" ? i.chairReserve ?? defaultChairReserveSec(i.deadlineSec!) : null;
  const effective = pf.usable.map((id) => ({
    id, adapter: i.localEndpoint ? "ollama-http" : adapterOf(id),
    model: (i.localEndpoint ? LOCAL_ONLY_MODELS[id]?.model : localModelTag(id)) ?? "provider-default",
    effort: MEMBER_REGISTRY[id]?.supportsEffort ? effort : null,
  }));
  const opening = openingPrompt({ mode: i.mode, question: i.question, artifact, contextFiles, findingsPatch, solo });

  const rankEligible = shape === "full" && pf.usable.length >= 3;
  const kept = Math.min(artifact.length, RANK_ARTIFACT_CLIP_CHARS);
  const headerUnits = Math.min(kept, src.patchRange!.start);
  const patchUnits = Math.min(kept, src.patchRange!.end) - headerUnits; // the clip's overlap with the patch range
  const stages: ReviewPreview["prompts"]["stages"] = [
    { stage: "answer", artifact: "full" },
    { stage: "rank", artifact: rankEligible ? { units: rankArtifactExcerpt(artifact).length, clipped: artifact.length > RANK_ARTIFACT_CLIP_CHARS, headerUnits, patchUnits, attachmentUnits: kept - headerUnits - patchUnits } : "none" },
    { stage: "rank_repair", artifact: "none" },
    { stage: "debate", artifact: "none" },
    { stage: "chairman", artifact: solo ? "none" : "full" },
  ];
  const chair: ReviewPreview["chair"] = solo ? { mode: "none", id: null, fallback: false }
    : { mode: i.chairman.mode, id: i.chairman.mode === "fixed" ? i.chairman.id : null, fallback: shape === "full" };

  const fingerprintInput = {
    v: ENCODING_VERSION, templates: PROMPT_TEMPLATE_VERSION, artifact, question: i.question, patchRange: src.patchRange,
    source: {
      selector: src.selector, base: src.base ?? null, baseSha: src.baseSha, headSha: src.headSha, paths: src.paths,
      ...(src.includeUntracked ? { includeUntracked: true, untrackedAdded: src.untrackedAdded } : {}), // only when opted in: every other fingerprint is unchanged
    },
    workspace: i.workspace, dispatchDir: i.workspace, mode: i.mode,
    roster: effective.map((m) => ({ ...m, routing: m.id.startsWith("local-") ? localRouting(i.localEndpoint) : null })),
    effort, hygiene: hygieneFromEnv(), localOnly: !!i.localEndpoint, save: !i.noSave, chair, shape, rounds,
    deadlineSec: i.deadlineSec, chairReserveSec, callBudget, timeoutMs: DEFAULTS.timeoutMs, opening,
  };
  const fingerprint = "sha256:" + createHash("sha256").update(JSON.stringify(fingerprintInput)).digest("hex");

  const preview: ReviewPreview = {
    ...pv, status: "ready", fingerprint, blockers: [],
    members: { ...pv.members, effective }, chair, shape, rounds, chairReserveSec, callBudget,
    prompts: { steering: size(i.question), opening: { kind: solo ? "solo" : "opening", ...size(opening), ...(i.includePreviewText ? { text: opening } : {}) }, stages },
  };
  return {
    status: "ready", preview, fingerprint, mode: i.mode, question: i.question, artifact, artifactSource, findingsPatch, contextFiles,
    roster: pf.roster, usable: pf.usable, skippedMembers: pf.skippedMembers, solo, quick: i.quick, effort, chairman: i.chairman, rounds,
    noSave: i.noSave, deadlineSec: i.deadlineSec, chairReserveSec, fingerprintInput,
  };
}
