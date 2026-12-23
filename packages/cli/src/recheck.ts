import { NO_CALL_NOTE, RECHECK_EVIDENCE_CAP, saveRun } from "@council/engine";
import { installStopHandlers } from "./stop.js";
import { Args } from "./args.js";
import { resolveWorkspacePolicy, RunDeps } from "./run.js";
import { executeRecheck, isOpError, prepareRecheck, recheckChildRecord, recheckRowLine } from "./recheck-op.js";

const DEADLINE_MS = 120_000;

/** `council review --recheck <run-id> --finding <spec>`: at most one model call; returns the exit code. */
export async function recheckCommand(args: Args, deps: RunDeps): Promise<number> {
  const { out, err } = deps;
  const stop = (msg: string): number => { err(msg); return 2; };

  const ws = await resolveWorkspacePolicy(deps);
  if ("error" in ws) return stop(ws.error);
  if (ws.unresolved !== undefined) return stop(`--recheck: cannot resolve workspace (${ws.unresolved})`);
  const { workspace, policy } = ws;

  const prep = await prepareRecheck({ workspace, policy, parentId: args.recheck!, spec: args.findingSpec!, ...(args.membersGiven ? { member: args.members[0] } : {}), cwd: deps.cwd });
  if (isOpError(prep)) return stop(prep.message);
  const { parent, targets, evidence, parentLine, where, member: id, overCap } = prep;
  const save = !args.noSave && !policy?.noSave;

  if (args.preview) {
    out([
      `recheck of ${parent.runId}`,
      `findings: ${targets.map((t) => `#${t.id} ${t.path}`).join(", ")}`,
      `base ${prep.baseSha.slice(0, 7)} · HEAD ${prep.headSha?.slice(0, 7) ?? "none"}`,
      `evidence: ${evidence.chars} / ${RECHECK_EVIDENCE_CAP} chars`,
      `save: ${save ? "on" : "off"}`,
      `member: ${id} (${where})`,
      ...(parentLine ? [parentLine] : []),
      ...evidence.settled.map(recheckRowLine),
      overCap ? `0 calls now / execution refused` : evidence.pending.length ? `0 calls now / 0 or 1 on execution` : `0 calls now / 0 on execution`,
    ].join("\n"));
    if (overCap) { err(overCap); return 2; }
    return 0;
  }
  if (overCap) return stop(overCap);

  const controller = new AbortController();
  const removeStop = installStopHandlers(controller);
  const deadlineMs = deps.recheckDeadlineMs ?? DEADLINE_MS;
  const deadlineAt = Date.now() + deadlineMs;
  let deadlineHit = false;
  const timer = setTimeout(() => { if (!controller.signal.aborted) { deadlineHit = true; controller.abort(); } }, deadlineMs);
  timer.unref();
  const done = () => { removeStop(); clearTimeout(timer); };
  const failed = (msg: string): number => {
    done();
    if (controller.signal.aborted && !deadlineHit) return Number(process.exitCode ?? 1); // Ctrl-C and friends keep their code
    err(deadlineHit ? `deadline reached after ${Math.round(deadlineMs / 1000)}s` : msg);
    return 1;
  };

  if (evidence.pending.length) err(`recheck: 1 call to ${id} (${where})`);
  const res = await executeRecheck(prep, { signal: controller.signal, deadlineAt, deps });
  if ("aborted" in res) return failed("cancelled");
  if (isOpError(res)) return failed(res.detail ?? res.message);
  done();
  const { rows, replyErrors, usage } = res;

  const code = rows.every((r) => r.status === "resolved") ? 0 : 3;
  if (args.json) {
    out(JSON.stringify({
      parentRunId: parent.runId, member: id, baseSha: prep.baseSha, headSha: prep.headSha, rows,
      diagnostics: { settled: evidence.settled.map((r) => ({ id: r.id, reason: r.reason, reasonCode: r.reasonCode })), replyErrors }, usage,
    }, null, 2));
  } else {
    for (const r of rows) out(recheckRowLine(r));
    if (res.calls === 0) out(NO_CALL_NOTE);
    out(`status is one model's judgement (${id}), not a test run`);
    if (parentLine) out(parentLine);
  }

  if (save) {
    const rec = recheckChildRecord(prep, res, workspace);
    try { err(`saved: ${(await saveRun(rec)).jsonPath}`); }
    catch (e) { err(`warning: could not save recheck: ${(e as Error).message}`); }
  }
  return code;
}
