// Pure, DOM-free helpers for the start form and the single-member answer; tested like usage.js.

/** The form guard: one member is enough, since a lone answer is returned as such. */
export const memberSelectionError = (ids) => (ids.length < 1 ? "select at least 1 member" : null);

/** One line per skipped member; the caller must set them as text, never as HTML. */
export const skippedLines = (rows) => rows.map((r) => `Skipped ${r.memberId}: ${r.reason}`);

/** The relabelled card for a single-member answer, or null for any other outcome. */
export function singleAnswerView(transcript) {
  if (transcript?.outcome !== "single_member_answer" || !transcript.singleMemberAnswer) return null;
  const { memberId, text } = transcript.singleMemberAnswer;
  return { memberId, heading: `Single-member answer (${memberId})`, text };
}
