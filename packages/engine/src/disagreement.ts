import { Ballot } from "./types.js";

/** Computed over the active voter set (ballots present). */
export function disagreementScore(ballots: Ballot[]): "high" | "low" {
  const n = ballots.length;
  if (n <= 1) return "low";
  const firstPicks = ballots.map((b) => b.order[0]).filter((x): x is string => Boolean(x));
  const counts = new Map<string, number>();
  for (const p of firstPicks) counts.set(p, (counts.get(p) ?? 0) + 1);
  const top = Math.max(...counts.values());
  if (n === 2) return top === 2 ? "low" : "high";
  return top > n / 2 ? "low" : "high"; // strict majority -> agreement
}
