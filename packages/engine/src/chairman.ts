import { DEFAULTS } from "./config.js";
import { ChairmanSetting, LeaderboardEntry, MemberId, MemberState } from "./types.js";

const eligible = (id: MemberId, states: Record<MemberId, MemberState>) => states[id] === "ok";

/**
 * Choose the chairman, applying fallback ordering:
 * next-ranked eligible -> configured default -> any remaining ok member.
 * Returns null if no member is eligible.
 */
export function selectChairman(
  setting: ChairmanSetting,
  leaderboard: LeaderboardEntry[],
  states: Record<MemberId, MemberState>,
  defaultId: MemberId,
): MemberId | null {
  const ranked = leaderboard.map((e) => e.memberId);
  const ordered: MemberId[] =
    setting.mode === "fixed" ? [setting.id, ...ranked, defaultId] : [...ranked, defaultId];

  for (const id of ordered) {
    if (eligible(id, states)) return id;
  }
  const anyOk = Object.keys(states).find((id) => eligible(id, states));
  return anyOk ?? null;
}

/**
 * Quick-pass chair (no ranking, no fallback loop): the fixed chairman, or the
 * default chairman when voted, if it answered ok; else the first ok member in
 * roster order. Null when nobody answered.
 */
export function selectQuickChairman(
  setting: ChairmanSetting,
  states: Record<MemberId, MemberState>,
  rosterIds: MemberId[],
): MemberId | null {
  const candidate = setting.mode === "fixed" ? setting.id : (DEFAULTS.chairman as { id: MemberId }).id;
  if (eligible(candidate, states)) return candidate;
  return rosterIds.find((id) => eligible(id, states)) ?? null;
}
