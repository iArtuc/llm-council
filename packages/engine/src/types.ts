export type MemberId = string;
export type Stage = "answer" | "rank" | "debate" | "chairman";
export type MemberState = "ok" | "partial" | "failed";

export type CouncilMode = "ask" | "critique" | "review" | "decide";
/** Reasoning effort levels; claude, codex and agy all accept every one of these verbatim. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export type MemberErrorKind = "timeout" | "exit" | "empty" | "parse" | "invalid" | "cancelled";

/** Which timeout window fired (only set when kind === "timeout"). */
export type TimeoutReason = "no-output" | "idle" | "ceiling" | "cutoff";

export class MemberError extends Error {
  constructor(
    public readonly memberId: MemberId,
    public readonly kind: MemberErrorKind,
    message: string,
    public readonly raw = "",
    public readonly timeoutReason?: TimeoutReason,
  ) {
    super(message);
    this.name = "MemberError";
  }
}

/** How isolated a subscription CLI member runs from the user's own CLI setup. */
export interface MemberHygiene {
  /** Keep each call as a resumable CLI session (default false: claude/codex calls are not saved). */
  keepSessions?: boolean;
  /** Strip the user's personal setup: claude `--safe-mode --strict-mcp-config`, codex `--ignore-user-config`. */
  neutral?: boolean;
}

/** Per-call options an adapter may honour. */
export interface AskOptions {
  /** JSON Schema the reply must satisfy. Adapters whose CLI has a structured-output
   *  flag enforce it; others ignore it (the tolerant ranking parser still applies). */
  jsonSchema?: Record<string, unknown>;
  /** Called with whatever token/cost accounting the CLI reports for this call (if any). */
  onUsage?: (usage: MemberUsage) => void;
  /** Called once the CLI process is actually spawned (after any spawn-slot wait). */
  onSpawn?: () => void;
}

/** Token/cost accounting a CLI reported for one call. Absent fields = not reported. */
export interface MemberUsage {
  /** All prompt-side tokens, cached ones included. */
  inputTokens?: number;
  outputTokens?: number;
  /** API-equivalent price the CLI reports (claude); notional on a subscription. */
  costUsd?: number;
}

/** One member's work in one stage (rank's repair retry is folded into the same entry). */
export interface UsageEntry extends MemberUsage {
  /** CLI processes this entry covers when more than one (a rank retry); absent means 1. */
  calls?: number;
  /** Why the first call failed when a retry followed (`<kind>: <message>`, at most 300 chars). */
  retryReason?: string;
  stage: Stage;
  round?: number;
  memberId: MemberId;
  ok: boolean;
  elapsedMs: number;
}

export interface StageTiming {
  stage: Stage;
  round?: number;
  elapsedMs: number;
}

/** A council member: knows how to ask one CLI and stream back text chunks. */
export interface CouncilMember {
  id: MemberId;
  name: string;
  /** Yields text chunks; an empty string is a liveness heartbeat, not output.
   *  Throws MemberError on failure. */
  ask(prompt: string, signal: AbortSignal, opts?: AskOptions): AsyncIterable<string>;
  /**
   * Members sharing a non-empty group are run one-at-a-time within a stage
   * (members in other groups, or with no group, still run in parallel). Used so
   * multiple local Ollama models never load into memory simultaneously on one machine.
   */
  concurrencyGroup?: string;
  /** True when ask() calls `opts.onSpawn` once its process starts; runMember then starts
   *  the timeout windows there, so time queued for a spawn slot is not counted. */
  reportsSpawn?: boolean;
  /**
   * True for models that emit <think>…</think> reasoning chains (e.g. DeepSeek-R1).
   * Their stored answers are stripped of think blocks before reaching the
   * chairman/debate prompts; the rank stage strips defensively regardless.
   */
  reasoning?: boolean;
}

/** The three timeout windows for a single member call (see member-run.ts). */
export interface MemberTimeouts {
  /** Absolute wall-clock cap for this call; = CouncilOptions.timeoutMs. */
  hardCeilingMs: number;
  /** Max time before the first chunk. Defaults to MEMBER_FIRST_OUTPUT_GRACE_MS. */
  firstOutputGraceMs?: number;
  /** Max idle time BETWEEN chunks once streaming has begun (reset on every chunk). Defaults to MEMBER_IDLE_TIMEOUT_MS. */
  idleMs?: number;
}

export type RoundsSetting = number | "auto";
export type ChairmanSetting = { mode: "fixed"; id: MemberId } | { mode: "voted" };

export interface CouncilOptions {
  question?: string;                 // optional; defaults to "" (modes tolerate empty)
  mode?: CouncilMode;                // defaults to "ask"
  artifact?: string;                 // material under review (already size-validated by caller)
  members: CouncilMember[];
  rounds: RoundsSetting;
  chairman: ChairmanSetting;
  timeoutMs: number;
  signal?: AbortSignal;
  shuffle?: <T>(items: T[]) => T[];
  /** Caller-supplied unique id; falls back to a per-process counter when absent. */
  runId?: string;
  /** Set by the CLI when the artifact is a captured git diff: asks the chairman for grounded findings. */
  artifactKind?: "git-diff";
  /** decide only: the run assesses fresh evidence reports with these ids (R1..Rn); the chair adds an Evidence assessment section. */
  evidenceReportIds?: string[];
  /** Single pass: answers + one chairman attempt, no rank/debate (ignores `rounds`). */
  quick?: boolean;
  /** CLI/MCP only: with fewer than two usable answers, skip rank/debate/chairman and return the lone answer. */
  singleAnswer?: "return";
  /** Answer stage only: ms after the stage starts at which members still running are cut off. */
  answerCutoffMs?: number;
  /** CLI only: git-diff review/critique with exactly one member. */
  soloReview?: true;
  /** CLI/MCP git-diff runs: the exact Git patch inside the artifact (no header, no attachments); findings validate against it. */
  findingsPatch?: string;
  /** CLI only: context files follow the patch in the artifact; gates the supplemental-context prompt notes. Needs findingsPatch. */
  contextFiles?: true;
}

export type RunOutcome = "council_verdict" | "single_member_answer" | "solo_review" | "no_verdict" | "failed" | "cancelled";

export interface Ballot {
  reviewer: MemberId;
  /** Member ids in ranked order (best first), de-anonymized. */
  order: MemberId[];
  critiques: Record<MemberId, string>;
}

export interface DissentEntry {
  reviewer: MemberId;
  text: string;
}

export interface DissentContext {
  /** For each member's answer, the attributed critiques peers gave it. */
  critiquesByMember: Record<MemberId, DissentEntry[]>;
  /** "unknown" when no ballot exists (two members, a quick pass, or every ballot failed). */
  disagreement: "high" | "low" | "unknown";
  note: string;
}

export interface VerdictSections {
  verdict: string;
  /** decide only: set from an explicit "Recommend:" / "Hold:" prefix on the verdict's first line. */
  disposition?: "recommend" | "hold";
  decidingConstraint?: string;
  evidenceThatWouldChangeIt?: string;
  contention?: string;
  dissent?: string;
}

export interface AnonCouncilView {
  /** Answers in rank order, anonymized to stable labels. */
  answers: Array<{ label: string; text: string }>;
  /** Per-label peer critiques of that answer (reviewer identity dropped). */
  critiquesByLabel: Record<string, string[]>;
  /** "unknown" when no ballot exists (two members, a quick pass, or every ballot failed). */
  disagreement: "high" | "low" | "unknown";
  /** Identity-free disagreement summary (no member ids). */
  note: string;
}

export interface LeaderboardEntry {
  memberId: MemberId;
  points: number;
  firstPlaceVotes: number;
}

export type CouncilEvent =
  | { type: "run_start"; runId: string; question: string }
  | { type: "stage_start"; stage: Stage; round?: number; members?: MemberId[] }
  | { type: "member_start"; stage: Stage; memberId: MemberId; firstOutputGraceMs: number; idleMs: number; hardCeilingMs: number }
  | { type: "member_chunk"; stage: Stage; memberId: MemberId; text: string }
  | { type: "member_answer"; stage: Stage; memberId: MemberId; text: string }
  | { type: "member_error"; stage: Stage; memberId: MemberId; kind: MemberErrorKind; message: string; raw?: string; elapsedMs?: number; timeoutReason?: TimeoutReason }
  | { type: "rankings"; leaderboard: LeaderboardEntry[]; ballots: Ballot[]; fallback?: "no_valid_ballots" }
  | { type: "debate_round"; round: number; answers: Record<MemberId, string> }
  | { type: "chairman_verdict"; memberId: MemberId; text: string; sections?: VerdictSections; findings?: FindingsResult; evidenceAssessment?: EvidenceAssessmentResult }
  | { type: "done"; transcript: Transcript };

export type EvidenceStatus = "satisfied" | "not_satisfied" | "unclear";
export type EvidenceAssessmentResult =
  | { ok: true; status: EvidenceStatus; reports: string[]; rationale: string }
  | { ok: false; reason: string };

export interface Finding {
  path: string;
  line: number;
  endLine?: number;
  side: "new" | "old";
  severity: "blocker" | "major" | "minor" | "nit";
  title: string;
  evidence: string;
  impact: string;
  fix?: string;
}

export interface FindingsResult {
  items: Finding[];
  dropped: Array<{ finding: unknown; reason: "unknown path" | "line not in diff" | "evidence not found" | "bad shape" }>;
  parseError?: string;
}

export type FindingsResultStatus = "unavailable" | "partially_rejected" | "all_rejected" | "retained" | "empty";

export interface Transcript {
  runId: string;
  question: string;
  answers: Record<MemberId, string>;
  states: Record<MemberId, MemberState>;
  leaderboard: LeaderboardEntry[];
  debateRounds: Array<Record<MemberId, string>>;
  chairmanId: MemberId | null;
  verdict: string | null;
  /** Best-effort split of the verdict into contention/dissent (judgment modes). */
  verdictSections?: Partial<VerdictSections>;
  errors: Array<{ stage: Stage; memberId: MemberId; kind: MemberErrorKind; message: string; raw?: string; elapsedMs?: number; timeoutReason?: TimeoutReason }>;
  /** Set when the run ends with no verdict: explains why (cancelled or all members failed). */
  error?: string;
  /** Per member per stage wall-clock + CLI-reported tokens (always set by runCouncil). */
  usage?: UsageEntry[];
  /** Wall-clock per stage, in run order (always set by runCouncil). */
  stageTimings?: StageTiming[];
  /** Set only when the answer cutoff fired: members cut off or not started (not counted as answers). */
  cutoffMembers?: MemberId[];
  /** Diff reviews only: chairman findings checked against the patch. */
  findings?: FindingsResult;
  /** Diff reviews only: `classifyFindingsResult(findings)`, `unavailable` also when the run ended with no result. */
  findingsResultStatus?: FindingsResultStatus;
  /** Diff reviews only: the chairman's unparsed reply (verdict holds the prose without the JSON block). */
  chairmanRaw?: string;
  /** Set only for a quick pass (no ranking, one chairman attempt). */
  quick?: true;
  /** Set when every initial ballot failed and one unranked chair attempt ran instead. */
  rankingFallback?: "no_valid_ballots";
  /** Members whose non-blank answers reached the chair that produced the verdict, in prompt order. */
  chairInputMemberIds?: MemberId[];
  /** Always set by runCouncil; absent on legacy saved records. */
  outcome?: RunOutcome;
  /** Set when singleAnswer "return" ended the run with one usable answer. */
  singleMemberAnswer?: { memberId: MemberId; text: string };
  /** Evidence follow-ups only: the chair's checked assessment of the fresh reports, or why there is none. */
  evidenceAssessment?: EvidenceAssessmentResult;
  /** One-reviewer diff review: the prose with the findings block removed. */
  soloReview?: { memberId: MemberId; text: string };
}
