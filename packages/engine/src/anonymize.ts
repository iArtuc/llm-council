import { AnonCouncilView, DissentContext, MemberId } from "./types.js";

export const LABELS = "ABCDEFGHIJ".split("");

export interface BallotView {
  labels: Array<{ label: string; memberId: MemberId; text: string }>;
  labelToMember: Record<string, MemberId>;
}

export function fisherYates<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function genericizeNote(note: string): string {
  if (note.startsWith("unanimous")) return "the council unanimously favored one answer";
  if (note.startsWith("majority")) return "a majority favored one answer";
  if (note.startsWith("split")) return "first-place picks were split";
  return "no rankings were available";
}

/**
 * Build the anonymized view handed to the chairman: answers in rank order under
 * stable labels (A, B, …), critiques keyed by those labels with reviewer ids
 * dropped, and an identity-free disagreement note. No member id reaches the
 * chairman prompt.
 */
export function buildAnonCouncilView(
  orderedIds: MemberId[],
  answers: Record<MemberId, string>,
  dissent: DissentContext,
): AnonCouncilView {
  const labelOf = new Map<MemberId, string>();
  orderedIds.forEach((id, i) => labelOf.set(id, LABELS[i]));
  return {
    answers: orderedIds.map((id) => ({ label: labelOf.get(id)!, text: answers[id] ?? "(no answer)" })),
    critiquesByLabel: Object.fromEntries(
      orderedIds.map((id) => [labelOf.get(id)!, (dissent.critiquesByMember[id] ?? []).map((e) => e.text)]),
    ),
    disagreement: dissent.disagreement,
    note: genericizeNote(dissent.note),
  };
}

/**
 * Produce one reviewer's anonymized view of all answers.
 * Order is shuffled (per call) so the reviewer can't spot its own by position.
 */
export function buildBallotView(
  answers: Record<MemberId, string>,
  shuffle: <T>(items: T[]) => T[] = fisherYates,
): BallotView {
  const ids = shuffle(Object.keys(answers));
  const labels = ids.map((memberId, i) => ({ label: LABELS[i], memberId, text: answers[memberId] }));
  const labelToMember: Record<string, MemberId> = {};
  for (const l of labels) labelToMember[l.label] = l.memberId;
  return { labels, labelToMember };
}
