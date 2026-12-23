import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_MEMBERS, buildRoster, DEFAULTS, defaultChairReserveSec, doctor, dryRunMember, Effort, makeRunId,
  formatReviewBudgets, parseReviewSuite, renderReviewEvalMarkdown, reviewEvalBudgets, runReviewEval, saveEval, strictBreaches,
} from "@council/engine";
import type { RunDeps } from "./run.js";
import { installStopHandlers } from "./stop.js";
import type { Args } from "./args.js";

const MANIFEST = new URL("../../../evals/review/manifest.json", import.meta.url);

function fail(msg: string): never { console.error(msg); process.exit(2); }

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** Env vars that would tell a member where the checkout (and so the answer key) is. PATH is kept: it must find the member CLIs. */
const revealsCheckout = (k: string, v: string | undefined) =>
  k !== "PATH" && (["INIT_CWD", "PWD", "OLDPWD"].includes(k) || /^(pnpm_|npm_)/i.test(k) || !!v?.includes(REPO_ROOT));

/** Run `fn` with the process cwd in a fresh empty temp dir and checkout-revealing env vars removed (member CLIs
 *  inherit both); relative PATH entries are pinned to the invoking dir so calls resolve what doctor saw.
 *  Restores cwd and env and removes the dir afterwards. */
export async function withEmptyCwd<T>(fn: () => Promise<T>): Promise<T> {
  const orig = process.cwd();
  const env = { ...process.env };
  const dir = mkdtempSync(join(tmpdir(), "council-review-eval-"));
  for (const [k, v] of Object.entries(env)) if (revealsCheckout(k, v)) delete process.env[k];
  if (env.PATH) process.env.PATH = env.PATH.split(delimiter).map((p) => (!isAbsolute(p) ? resolve(orig, p) : p)).join(delimiter);
  process.chdir(dir);
  try { return await fn(); }
  finally {
    process.chdir(orig);
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `council eval --suite review`: labelled patches through quick, full and solo reviewers. */
export async function reviewEvalCommand(args: Args, deps?: Pick<RunDeps, "reviewEvalMember">): Promise<number | void> {
  const ids = args.members;
  for (const id of ids) if (!ALL_MEMBERS.includes(id)) fail(`unknown member "${id}"; valid: ${ALL_MEMBERS.join(", ")}`);
  const arms = args.arms ?? ["quick", "full", "solo"];
  if (arms.includes("full") && ids.length < 3) fail("the full arm needs at least 3 distinct --members");
  if (arms.includes("quick") && ids.length < 2) fail("the quick arm needs at least 2 distinct --members");
  const needChair = arms.includes("quick") || arms.includes("full");
  const chair = args.chair ?? (ids.includes("claude") ? "claude" : ids[0]);
  const soloId = args.solo ?? chair;
  for (const [flag, id] of [["--chair", args.chair], ["--solo", args.solo]] as const) {
    if (id !== undefined && !ids.includes(id)) fail(`${flag} ${id} must be one of the --members (${ids.join(", ")})`);
  }
  const effort: Effort = args.effort ?? "low";
  const deadlineSec = args.deadline ?? 120;
  const chairReserveSec = args.chairReserve ?? defaultChairReserveSec(deadlineSec);
  const wallCaps = { ...(args.soloWallCap !== undefined ? { soloSec: args.soloWallCap } : {}), ...(args.fullWallCap !== undefined ? { fullSec: args.fullWallCap } : {}) };
  const budgets = reviewEvalBudgets(arms, { quick: { deadlineSec, chairReserveSec }, wallCaps, timeoutMs: DEFAULTS.timeoutMs });

  let suite;
  try {
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
    suite = parseReviewSuite(manifest, (file) => {
      try { return readFileSync(new URL(file, MANIFEST), "utf8"); } catch { return undefined; }
    });
  } catch (e) {
    fail(`cannot load review suite: ${(e as Error).message}`);
  }

  const unknown = (args.fixtures ?? []).filter((id) => !suite.fixtures.some((f) => f.id === id));
  if (unknown.length) fail(`unknown fixture ${unknown.join(", ")}; valid: ${suite.fixtures.map((f) => f.id).join(", ")}`);
  const fixtures = args.fixtures ? suite.fixtures.filter((f) => args.fixtures!.includes(f.id))
    : suite.fixtures.filter((f) => !f.id.startsWith("h")); // the harder h* set runs only when named: it would double the default cost

  // Always the very first stderr line, before any probe or call.
  const F = fixtures.length, N = ids.length;
  const per = { quick: [N + 1, N + 1], full: [2 * N + 1, 4 * N], solo: [1, 1] } as const;
  const nominal = F * arms.reduce((n, a) => n + per[a][0], 0), ceiling = F * arms.reduce((n, a) => n + per[a][1], 0);
  console.error(
    `council eval --suite review: fixtures ${fixtures.map((f) => f.id).join(",")}; arms ${arms.join(",")}; members ${ids.join(",")}; ` +
    `${needChair ? `chair ${chair}; ` : ""}${arms.includes("solo") ? `solo ${soloId}; ` : ""}` +
    `~${nominal} model calls (up to ${ceiling}) ` +
    `(effort ${effort}). ${formatReviewBudgets(budgets)}` +
    (args.dryRun ? " Dry run: canned members, nothing is spent." : ""),
  );
  if (!args.dryRun && !args.yes) fail("This makes REAL model calls on your subscriptions. Re-run with --yes to spend that, or --dry-run to exercise the harness with canned members.");

  const controller = new AbortController();
  const removeStopHandlers = installStopHandlers(controller);
  // Solo-only dispatches just the solo reviewer: probe and build only that one.
  const used = arms.length === 1 && arms[0] === "solo" ? [soloId] : ids;
  let members;
  if (args.dryRun) members = used.map(deps?.reviewEvalMember ?? dryRunMember);
  else {
    const pre = await doctor(used, { signal: controller.signal });
    if (controller.signal.aborted) process.exit(process.exitCode ?? 1);
    const missing = pre.filter((r) => !r.ok).map((r) => r.memberId);
    if (missing.length) fail(`preflight failed: ${missing.join(", ")} not available (see council doctor)`);
    members = buildRoster(used, effort);
  }

  const run = () => runReviewEval({
    fixtures, members, arms, ...(needChair ? { chair } : {}), ...(arms.includes("solo") ? { solo: soloId } : {}),
    quick: { deadlineSec, chairReserveSec }, wallCaps, timeoutMs: DEFAULTS.timeoutMs,
    signal: controller.signal, onProgress: (m) => console.error(m),
  });
  // Live members have read-only workspace tools; an empty cwd keeps them from reading the answer key (manifest, tests).
  const result = args.dryRun ? await run() : await withEmptyCwd(run);
  removeStopHandlers();

  const report = renderReviewEvalMarkdown(result, effort);
  console.log(report);
  if (!args.noSave) {
    const evalId = makeRunId();
    try {
      const { dir } = await saveEval(evalId, {
        evalId, timestamp: new Date().toISOString(), suite: "review", suiteVersion: suite.version, dryRun: args.dryRun,
        settings: {
          members: ids, fixtures: fixtures.map((f) => f.id), arms, chair: needChair ? chair : undefined, solo: arms.includes("solo") ? soloId : undefined, effort, deadlineSec, chairReserveSec, timeoutMs: DEFAULTS.timeoutMs,
          ...(budgets.solo ? { soloWallCapSec: budgets.solo.wallSec } : {}), ...(budgets.full ? { fullWallCapSec: budgets.full.wallSec } : {}),
        }, ...result,
      }, report);
      console.error(`saved: ${dir}`);
    } catch (e) {
      console.error(`warning: could not save eval: ${(e as Error).message}`);
    }
  }
  // A user stop keeps its signal code; strict only judges completed runs.
  if (result.cancelled || !args.strict) return;
  const breaches = strictBreaches(result);
  if (breaches.length === 0) return;
  console.error(`strict: ${breaches.length} broken arm(s): ${breaches.join(", ")}`);
  return 1;
}
