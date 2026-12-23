import { MemberErrorKind, MemberId, RunOutcome, Stage, Transcript } from "./types.js";

/** The one stage note shown on every surface when the unranked fallback runs. */
export const UNRANKED_NOTE = "No valid ballots. Synthesizing unranked opening responses. Debate skipped.";

export interface StageFailure {
  memberId: MemberId;
  stage: Stage;
  kind: MemberErrorKind;
  message: string;
}

export interface SkippedMember {
  memberId: MemberId;
  reason: string;
}

/** Non-cancelled member errors of a run. */
export function stageFailures(t: Pick<Transcript, "errors">): StageFailure[] {
  return t.errors
    .filter((e) => e.kind !== "cancelled")
    .map(({ memberId, stage, kind, message }) => ({ memberId, stage, kind, message }));
}

/** Legacy records have no outcome: a verdict means a council verdict, else failed. */
export function runOutcome(t: Pick<Transcript, "verdict" | "outcome">): RunOutcome {
  return t.outcome ?? (t.verdict !== null ? "council_verdict" : "failed");
}

export function skippedLine(s: SkippedMember): string {
  const hint = s.reason === "not found" ? " (install it, or leave it out of --members; see council doctor)" : "";
  return `Skipped ${s.memberId}: ${s.reason}${hint}`;
}

export function failureLine(f: StageFailure): string {
  return `${f.memberId} failed in ${f.stage} (${f.kind}): ${f.message}`;
}

/** Members with a non-blank answer after cleaning. Ignores states: a later rank or debate
 *  failure does not take back an answer the member already gave. */
export function usableAnswerIds(t: Pick<Transcript, "answers">): MemberId[] {
  return Object.keys(t.answers).filter((id) => t.answers[id].trim() !== "");
}
