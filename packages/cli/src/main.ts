import { HELP, wantsHelp } from "./help.js";
import { existsSync, readFileSync } from "node:fs";
import {
  ALL_MEMBERS, buildRoster, DEFAULTS, doctor, Effort,
  MODE_DEFAULT_EFFORT, makeRunId,
  saveProfile, loadProfile, listProfiles, deleteProfile, Profile,
  setDefaultProfile, readDefaultProfile, clearDefaultProfile, validateProfileName,
  dryRunMember, parseEvalQuestions, runEval, renderEvalMarkdown, saveEval, EvalQuestion,
  readPolicy, writePolicy, clearPolicy, policyDir, PolicyError,
} from "@council/engine";
import { isInsideGitWorktree, strictWorkspaceOf, WorkspaceError } from "./git-diff.js";
import { recheckCommand } from "./recheck.js";
import { reviewEvalCommand } from "./review-eval.js";
import { installStopHandlers } from "./stop.js";
import { Args, parseArgs, validateChairReserve } from "./args.js";
import { profileToArgv, argsToProfile, withProfile } from "./profile-args.js";
import { accountHome, doctorCommand, followCommand, logCommand, realDeps, resolveWorkspacePolicy, runCommand, RunDeps } from "./run.js";

function fail(msg: string): never { console.error(msg); process.exit(2); }

function summarizeProfile(p: Profile): string {
  const bits: string[] = [];
  if (p.mode) bits.push(p.mode);
  if (p.members?.length) bits.push(`${p.members.length} members`);
  if (p.effort) bits.push(p.effort);
  if (p.rounds !== undefined) bits.push(`rounds: ${p.rounds}`);
  if (p.chairman) bits.push(`chair: ${p.chairman.mode === "voted" ? "voted" : p.chairman.id}`);
  if (p.quick) bits.push("quick");
  if (p.deadline !== undefined) bits.push(`deadline ${p.deadline}s`);
  return bits.join(", ") || "(defaults)";
}

async function confirm(prompt: string): Promise<boolean> {
  process.stderr.write(prompt);
  if (!process.stdin.isTTY) return false; // non-interactive: never destructive
  const answer: string = await new Promise((res) => {
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", (d) => res(String(d).trim().toLowerCase()));
    process.stdin.resume();
  });
  process.stdin.pause();
  return answer === "y" || answer === "yes";
}

const STALE_DEFAULT = "invalid default profile; run 'council profile default --clear'";

/** loadProfile that treats an invalid stored name like a missing profile. */
async function loadNamedProfile(name: string): Promise<Profile | null> {
  return validateProfileName(name) ? loadProfile(name) : null;
}

/** The profile a run or follow should use: --profile, else the default pointer, else none. */
async function selectProfile(args: Args): Promise<Profile | null> {
  if (args.profile !== undefined) {
    return (await loadNamedProfile(args.profile)) ?? fail(`profile '${args.profile}' not found`);
  }
  const name = await readDefaultProfile();
  if (name === null) return null;
  return (await loadNamedProfile(name)) ?? fail(STALE_DEFAULT);
}

async function profileCommand(args: Args, deps: RunDeps): Promise<number | void> {
  const action = args.profileAction!;

  if (action === "list") {
    const profiles = await listProfiles();
    if (profiles.length === 0) { console.log("no saved profiles"); return; }
    for (const p of profiles) console.log(`${p.name}  ${p.savedAt}  ${summarizeProfile(p)}`);
    return;
  }

  if (action === "default") {
    if (args.profileClear) { await clearDefaultProfile(); console.log("default profile cleared"); return; }
    if (args.profileName !== undefined) {
      if (!validateProfileName(args.profileName) || !(await loadProfile(args.profileName))) fail(`no such profile: ${args.profileName}`);
      await setDefaultProfile(args.profileName);
      console.log(`default profile: ${args.profileName}`);
      return;
    }
    const current = await readDefaultProfile();
    if (current === null) { console.log("no default profile"); return; }
    if (!(await loadNamedProfile(current))) fail(STALE_DEFAULT);
    console.log(`default profile: ${current}`);
    return;
  }

  const name = args.profileName!;

  if (action === "show") {
    const p = await loadProfile(name);
    if (!p) fail(`profile '${name}' not found`);
    console.log(JSON.stringify(p, null, 2));
    return;
  }

  if (action === "delete") {
    const ok = await confirm(`delete profile '${name}'? (y/n) `);
    if (!ok) { console.error("cancelled"); return; }
    const deleted = await deleteProfile(name);
    console.log(deleted ? `deleted profile '${name}'` : `profile '${name}' not found`);
    return;
  }

  if (action === "save") {
    const profile = argsToProfile(args, name, new Date().toISOString());
    try {
      await saveProfile(profile);
      console.log(`saved profile '${name}'`);
    } catch (e) {
      fail(`cannot save profile '${name}': ${(e as Error).message}`);
    }
    return;
  }

  // action === "load": merge the profile under the user's CLI args, then run.
  const profile = await loadProfile(name);
  if (!profile) fail(`profile '${name}' not found`);
  const merged = validateChairReserve(parseArgs([...profileToArgv(profile), ...(args.profileRest ?? [])]));
  const scope = planScopeError(merged);
  if (scope) { deps.err(scope); return 2; }
  return runCommand(merged, deps);
}

/** The structured preview and the guarded run are for Git-diff review/critique only; checked after profile resolution on every path. */
function planScopeError(args: Args): string | undefined {
  const planFlag = args.requireFingerprint !== undefined ? "--require-fingerprint" : args.preview && args.json ? "--preview --json" : undefined;
  if (planFlag && args.mode !== "review" && args.mode !== "critique") return `${planFlag} only applies to Git-diff review or critique (council review|critique --diff ...)`;
  return undefined;
}

const BUNDLED_QUESTIONS = new URL("../../../evals/questions.json", import.meta.url);

/** Rough model-call count for one eval: per question, each member answers, ranks (3+
 *  members; again after a debate) and debates each round ("auto" = at most 1), plus the
 *  chairman and the judge. `max` adds the one retry every rank call may need. */
function estimateEvalCalls(questions: EvalQuestion[], members: number, rounds: Args["rounds"], judge: boolean): { calls: number; max: number } {
  const r = rounds === "auto" ? 1 : rounds;
  const ranks = members >= 3 ? (r > 0 ? 2 : 1) : 0;
  const calls = questions.length * (members * (1 + ranks + r) + 1 + (judge ? 1 : 0));
  return { calls, max: calls + questions.length * members * ranks };
}

async function evalCommand(args: Args) {
  let questions: EvalQuestion[];
  try {
    const raw = readFileSync(args.questionsFile ?? BUNDLED_QUESTIONS, "utf8");
    questions = parseEvalQuestions(JSON.parse(raw));
  } catch (e) {
    fail(`cannot load eval questions: ${(e as Error).message}`);
  }
  for (const id of args.members) {
    if (!ALL_MEMBERS.includes(id)) fail(`unknown member "${id}"; valid: ${ALL_MEMBERS.join(", ")}`);
  }
  const judgeId = args.judge === "none" ? undefined : args.judge ?? (args.chairman.mode === "fixed" ? args.chairman.id : args.members[0]);
  if (judgeId && !ALL_MEMBERS.includes(judgeId)) fail(`unknown judge "${judgeId}"; valid: ${ALL_MEMBERS.join(", ")}, none`);
  const effort: Effort = args.effort ?? MODE_DEFAULT_EFFORT.ask;

  if (!args.dryRun && !args.yes) {
    const { calls, max } = estimateEvalCalls(questions, args.members.length, args.rounds, !!judgeId);
    fail(
      `council eval makes REAL model calls on your subscriptions: ~${calls} calls (up to ${max} if every ranking needs its one retry) ` +
      `(${questions.length} questions × ${args.members.length} members, rounds ${args.rounds}, judge ${judgeId ?? "none"}, effort ${effort}).\n` +
      `Re-run with --yes to spend that, or --dry-run to exercise the harness with canned members.`,
    );
  }

  const controller = new AbortController();
  // A cancelled eval keeps the signal's exit code (130/143/129) after saving its partial report.
  const removeStopHandlers = installStopHandlers(controller);

  let members, judge;
  if (args.dryRun) {
    members = args.members.map(dryRunMember);
    judge = judgeId ? dryRunMember(judgeId) : undefined;
  } else {
    const pre = await doctor([...new Set([...args.members, ...(judgeId ? [judgeId] : [])])], { signal: controller.signal });
    if (controller.signal.aborted) process.exit(process.exitCode ?? 1);
    const ok = new Set(pre.filter((r) => r.ok).map((r) => r.memberId));
    const usable = args.members.filter((id) => ok.has(id));
    if (usable.length < 2) fail(`Need at least 2 working CLIs; available: ${usable.join(", ") || "none"}`);
    if (judgeId && !ok.has(judgeId)) fail(`judge "${judgeId}" CLI is not available (see council doctor)`);
    members = buildRoster(usable, effort);
    judge = judgeId ? buildRoster([judgeId], effort)[0] : undefined;
  }

  const result = await runEval({
    questions, members, judge, rounds: args.rounds, chairman: args.chairman, timeoutMs: DEFAULTS.timeoutMs,
    signal: controller.signal, onProgress: (m) => console.error(m),
  });
  removeStopHandlers();

  const report = renderEvalMarkdown(result);
  console.log(report);
  if (args.noSave) return;
  const evalId = makeRunId();
  try {
    const { dir } = await saveEval(evalId, {
      evalId, timestamp: new Date().toISOString(), dryRun: args.dryRun, effort, rounds: args.rounds,
      chairman: args.chairman, members: members.map((m) => m.id), ...result,
    }, report);
    console.error(`saved: ${dir}`);
  } catch (e) {
    console.error(`warning: could not save eval: ${(e as Error).message}`);
  }
}

/** Eval and the TUI cannot honour a workspace policy per run, so they refuse in a policy workspace (exit 2). */
async function policyRefusal(deps: RunDeps, surface: string): Promise<number | null> {
  const ws = await resolveWorkspacePolicy(deps);
  if ("error" in ws) { deps.err(ws.error); return 2; }
  if (!ws.policy) return null;
  deps.err(`${surface} is disabled by workspace policy. Use the CLI from this workspace.`);
  return 2;
}

const WORKSPACE_USAGE = "Usage: council workspace policy [--local-only] [--no-save] [--clear]";

/** `council workspace policy [--local-only] [--no-save] [--clear]`: show, set (replacing the whole rule) or clear. */
async function workspaceCommand(argv: string[], deps: RunDeps): Promise<number> {
  const flags = argv.slice(1);
  const known = ["--local-only", "--no-save", "--clear"];
  if (argv[0] !== "policy" || flags.some((f) => !known.includes(f)) || new Set(flags).size !== flags.length
    || (flags.includes("--clear") && flags.length > 1)) {
    deps.err(WORKSPACE_USAGE);
    return 2;
  }
  const home = accountHome(deps);
  let workspace: string;
  try {
    workspace = strictWorkspaceOf(deps.cwd);
  } catch (e) {
    if (!(e instanceof WorkspaceError)) throw e;
    deps.err(`Cannot verify workspace policy (cannot resolve workspace: ${e.message})`);
    return 2;
  }
  const label = (p: { localOnly: boolean; noSave: boolean }) => [p.localOnly && "--local-only", p.noSave && "--no-save"].filter(Boolean).join(" ");
  try {
    if (flags.includes("--clear")) {
      await clearPolicy(home, workspace);
      deps.out(`Workspace policy for ${workspace} cleared`);
    } else if (flags.length) {
      const next = { localOnly: flags.includes("--local-only"), noSave: flags.includes("--no-save") };
      // A store inside a repo (a dotfiles repo at ~) could be committed, reverted or cloned: never write there.
      let inRepo: boolean;
      try { inRepo = isInsideGitWorktree(existsSync(policyDir(home)) ? policyDir(home) : home); }
      catch (e) { if (!(e instanceof WorkspaceError)) throw e; deps.err(`Cannot verify workspace policy (cannot check the policy store: ${e.message})`); return 2; }
      if (inRepo) { deps.err(`Cannot verify workspace policy (the policy store ${policyDir(home)} is inside a git work tree)`); return 2; }
      await writePolicy(home, workspace, next);
      deps.out(`Workspace policy for ${workspace} set to ${label(next)}`);
    } else {
      const policy = await readPolicy(home, workspace);
      deps.out(`Workspace policy for ${workspace} is ${policy ? label(policy) : "unset"}`);
    }
  } catch (e) {
    if (!(e instanceof PolicyError)) throw e;
    deps.err(`Cannot verify workspace policy (${e.message})`);
    return 2;
  }
  return 0;
}

export async function main(rawArgs: string[], deps: RunDeps = realDeps, isTTY: boolean | undefined = process.stdin.isTTY): Promise<number | void> {
  if (wantsHelp(rawArgs)) { deps.out(HELP); return 0; }
  const { shouldRunInteractive } = await import("./interactive/entry.js");
  if (shouldRunInteractive(rawArgs, isTTY)) {
    const refused = await policyRefusal(deps, "Interactive mode");
    if (refused !== null) return refused;
    const { runInteractive } = await import("./interactive/app.js");
    return runInteractive();
  }
  if (rawArgs[0] === "workspace") return workspaceCommand(rawArgs.slice(1), deps);
  let args = parseArgs(rawArgs);
  if (args.command === "eval") {
    const refused = await policyRefusal(deps, "council eval");
    if (refused !== null) return refused;
  }
  if (args.recheck !== undefined) return recheckCommand(args, deps); // before profiles: none is ever applied; stdin is never read
  let profile: Profile | null = null;
  if ((args.command === "run" || args.command === "follow") && !args.noProfile) {
    profile = await selectProfile(args);
    if (profile) args = withProfile(rawArgs, args, profile);
  }
  validateChairReserve(args);
  const scope = planScopeError(args);
  if (scope) { deps.err(scope); return 2; }
  if (args.command === "mcp") return (await import("./mcp.js")).serveMcp(deps.policyHome, args.mcpWorktree, deps.cwd);
  if (args.command === "doctor") return doctorCommand(args, deps);
  if (args.command === "log") return logCommand(args, deps);
  if (args.command === "follow") return followCommand(args, deps, rawArgs, profile);
  if (args.command === "profile") return profileCommand(args, deps);
  if (args.command === "eval") return args.suite === "review" ? reviewEvalCommand(args, deps) : evalCommand(args);
  return runCommand(args, deps);
}

