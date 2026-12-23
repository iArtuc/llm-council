import type { Profile } from "@council/engine";
import { Args, parseArgs } from "./args.js";

/** Convert a profile into a CLI argv fragment. Only specified fields emit flags, so
 *  prepending this to the user's CLI args lets those args override (last-wins in parseArgs). */
export function profileToArgv(profile: Profile): string[] {
  const argv: string[] = [];
  if (profile.mode) argv.push("--mode", profile.mode);
  if (profile.effort) argv.push("--effort", profile.effort);
  if (profile.members && profile.members.length) argv.push("--members", profile.members.join(","));
  if (profile.rounds !== undefined) argv.push("--rounds", String(profile.rounds));
  if (profile.chairman) argv.push("--chairman", profile.chairman.mode === "voted" ? "voted" : profile.chairman.id);
  if (profile.quick) argv.push("--quick");
  if (profile.deadline !== undefined) argv.push("--deadline", String(profile.deadline));
  return argv;
}

/** Build a profile from parsed run args. Captures only fields the user can set; `effort`
 *  is stored only when explicitly given (otherwise it is resolved from mode at run time),
 *  and `mode` is stored only when set (bare `ask` is left implicit, matching Args). */
export function argsToProfile(args: Args, name: string, savedAt: string): Profile {
  const profile: Profile = { name, savedAt };
  if (args.mode) profile.mode = args.mode;
  if (args.effort) profile.effort = args.effort;
  if (args.members && args.members.length) profile.members = args.members;
  if (args.rounds !== undefined) profile.rounds = args.rounds;
  if (args.chairman) profile.chairman = args.chairman;
  if (args.quick) profile.quick = true;
  if (args.deadline !== undefined) profile.deadline = args.deadline;
  return profile;
}

const POSITIONAL_MODES = ["follow", "ask", "critique", "review", "decide"];

/** Re-parse the run's raw args with the profile's flags inserted after a leading command or
 *  mode token, so the user's own flags come later and win. The profile's mode is dropped when
 *  the user set one, and on `follow` (the parent's mode is inherited). */
export function withProfile(rawArgs: string[], args: Args, profile: Profile): Args {
  const at = rawArgs[0] !== undefined && POSITIONAL_MODES.includes(rawArgs[0]) ? 1 : 0;
  const dropMode = args.mode !== undefined || args.command === "follow";
  // A profile's quick would silently skip the rounds / voted chairman the user typed.
  const dropQuick = args.roundsGiven === true || args.votedGiven === true;
  const p = { ...profile, ...(dropMode ? { mode: undefined } : {}), ...(dropQuick ? { quick: undefined } : {}) };
  const fromProfile = profileToArgv(p);
  return parseArgs([...rawArgs.slice(0, at), ...fromProfile, ...rawArgs.slice(at)]);
}
