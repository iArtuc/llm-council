import { stripThink } from "./think.js";
import { Ballot, LeaderboardEntry, MemberError, MemberId } from "./types.js";

/**
 * Raw control chars (newlines, tabs, etc.) are never valid inside a JSON string,
 * yet some CLIs hard-wrap long lines with real newlines mid-value. Stripping C0
 * control chars only ever recovers otherwise-invalid JSON; it can't break a
 * well-formed (escaped) document, so it's safe as a fallback parse.
 */
function stripControl(s: string): string {
  return s.replace(/[\x00-\x1f]/g, "");
}

export function extractJson(rawInput: string): unknown {
  // Reasoning models prefix a <think>…</think> block whose stray braces would
  // derail the first-{ to last-} slice below; drop it first (no-op otherwise).
  const raw = stripThink(rawInput);
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fence?.[1], raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1), raw];
  for (const c of candidates) {
    if (!c) continue;
    for (const variant of [c.trim(), stripControl(c).trim()]) {
      try {
        return JSON.parse(variant);
      } catch {
        /* try next variant / candidate */
      }
    }
  }
  throw new Error("no json");
}

/** JSON Schema for one reviewer's ballot over `labels`. Every property is required and
 *  additionalProperties is false so it also satisfies strict (OpenAI-style) structured output. */
export function rankingSchema(labels: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      ranking: { type: "array", items: { type: "string", enum: labels } },
      critiques: {
        type: "object",
        properties: Object.fromEntries(labels.map((l) => [l, { type: "string" }])),
        required: labels,
        additionalProperties: false,
      },
    },
    required: ["ranking", "critiques"],
    additionalProperties: false,
  };
}

export function parseRanking(
  reviewer: MemberId,
  raw: string,
  labelToMember: Record<string, MemberId>,
): Ballot {
  let obj: any;
  try {
    obj = extractJson(raw);
  } catch {
    throw new MemberError(reviewer, "parse", "ranking is not valid JSON", raw);
  }
  const labels = Object.keys(labelToMember);
  const ranking: unknown = obj?.ranking;
  if (!Array.isArray(ranking)) {
    throw new MemberError(reviewer, "invalid", "ranking missing or not an array", raw);
  }
  const seen = new Set<string>();
  for (const l of ranking) {
    if (typeof l !== "string" || !(l in labelToMember)) {
      throw new MemberError(reviewer, "invalid", `unknown label ${String(l)}`, raw);
    }
    if (seen.has(l)) throw new MemberError(reviewer, "invalid", `duplicate label ${l}`, raw);
    seen.add(l);
  }
  if (seen.size !== labels.length) {
    throw new MemberError(reviewer, "invalid", "ranking missing labels", raw);
  }
  const order = ranking.map((l: string) => labelToMember[l]);
  const critiques: Record<MemberId, string> = {};
  const rawCritiques = obj?.critiques ?? {};
  for (const [label, member] of Object.entries(labelToMember)) {
    critiques[member] = typeof rawCritiques[label] === "string" ? rawCritiques[label] : "";
  }
  return { reviewer, order, critiques };
}

/** Borda count normalized by appearances: a candidate's score is its mean
 *  points across only the ballots that ranked it. In a ballot of n members,
 *  rank i (0-based) earns n-1-i points. Normalizing keeps candidates that
 *  appear in more ballots (e.g. when a reviewer's own ranking fails) from
 *  being mechanically favored. */
export function aggregate(ballots: Ballot[], members: MemberId[]): LeaderboardEntry[] {
  const points: Record<MemberId, number> = {};
  const firsts: Record<MemberId, number> = {};
  const appearances: Record<MemberId, number> = {};
  for (const m of members) {
    points[m] = 0;
    firsts[m] = 0;
    appearances[m] = 0;
  }
  for (const b of ballots) {
    const n = b.order.length;
    b.order.forEach((m, i) => {
      if (!(m in points)) return;
      points[m] += n - 1 - i;
      appearances[m] += 1;
      if (i === 0) firsts[m] += 1;
    });
  }
  // A member no ballot ranked (the only voter excludes itself) was not judged: the middle score, not last place.
  const unjudged = ballots.length ? ballots.reduce((sum, b) => sum + (b.order.length - 1) / 2, 0) / ballots.length : 0;
  return members
    .map((m) => ({
      memberId: m,
      points: appearances[m] > 0 ? points[m] / appearances[m] : unjudged,
      firstPlaceVotes: firsts[m],
    }))
    .sort(
      (a, b) =>
        b.points - a.points ||
        b.firstPlaceVotes - a.firstPlaceVotes ||
        a.memberId.localeCompare(b.memberId),
    );
}
