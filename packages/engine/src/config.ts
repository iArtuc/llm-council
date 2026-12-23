import { ChairmanSetting, RoundsSetting } from "./types.js";

export const MAX_ROUNDS = 5;
/** Bounds of a review run's wall-clock deadline (seconds), shared by the CLI and MCP. */
export const MIN_DEADLINE_SEC = 10;
export const MAX_DEADLINE_SEC = 3600;
export const MAX_CONCURRENT_SPAWNS = 8;
export const MAX_ACTIVE_RUNS = 4;
export const MAX_QUESTION_CHARS = 8000;
/** Eval question-set bounds, checked at load so an oversized set fails before any call:
 *  the judge prompt (question + reference + rubric + clipped answers) goes through argv. */
export const MAX_EVAL_QUESTIONS = 100;
export const MAX_EVAL_FIELD_CHARS = 4000;

/** Per-member timeout bounds (ms). The hard ceiling is the single user-facing knob;
 *  grace and idle are internal windows (see member-run.ts). */
export const MIN_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 3_600_000; // 60 min

/** Max time a member may take before its FIRST output chunk (covers buffering CLIs
 *  and model-load latency); we cannot tell "buffering" from "hung" without output. */
export const MEMBER_FIRST_OUTPUT_GRACE_MS = 300_000; // 5 min
/** Max idle time BETWEEN chunks once streaming has begun (reset on every chunk). */
export const MEMBER_IDLE_TIMEOUT_MS = 90_000; // 90 s

/** Per-fixture wall-clock caps of the review eval's solo and full arms (quick has its own deadline). */
export const REVIEW_EVAL_SOLO_WALL_CAP_SEC = 300;
export const REVIEW_EVAL_FULL_WALL_CAP_SEC = 600;

/** Max time one `--version` probe in `doctor` may take before it is killed. */
export const DOCTOR_TIMEOUT_MS = 15_000;
/** Bound on a local-only run's whole Ollama verification (/api/status + /api/show, headers and bodies). */
export const OLLAMA_VERIFY_TIMEOUT_MS = 10_000;

export const MAX_ARTIFACT_CHARS = 24_000;
export const ANSWER_CLIP_CHARS = 6_000;
/** Artifact excerpt shown to critique/review reviewers so they can check findings against it. */
export const RANK_ARTIFACT_CLIP_CHARS = 8_000;
export const WEB_BODY_LIMIT = 512 * 1024;

export const CRITIQUE_CLIP_CHARS = 300;
export const MAX_CRITIQUE_DIGEST_CHARS = 3_000;

/** transcript.error value when a run is aborted; matched by callers to skip saving. */
export const CANCELLED_ERROR = "council cancelled";

export const DEFAULTS = {
  // One local voice by default (qwen3.5:27b) to keep a default run light; the other
  // local models (local-deepseek, local-gemma) are opt-in via --members / UI checkboxes.
  members: ["claude", "codex", "gemini", "local-qwen"],
  rounds: "auto" as RoundsSetting,
  chairman: { mode: "fixed", id: "claude" } as ChairmanSetting,
  timeoutMs: 1_200_000, // 20 min — the per-member hard ceiling
};

/** Seconds a quick run with deadline D (s) keeps for the chair after the answer cutoff. */
export function defaultChairReserveSec(deadlineSec: number): number {
  return Math.min(Math.max(10, Math.min(60, Math.round(deadlineSec / 4))), deadlineSec - 5);
}
