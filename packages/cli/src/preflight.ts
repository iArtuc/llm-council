import { checkOrdinaryMembers, CouncilMember, Effort, fromCheck, isLocalId, MemberCheck, ordinaryHostError, LOCAL_ONLY_MODELS, LocalCheck, localOnlyRoster, OllamaEndpoint, SkippedMember, verifyLocalOllama } from "@council/engine";
import type { RunDeps } from "./run.js";

export { isLocalId, ordinaryHostError };
export type { MemberCheck };

/** Checks `ids` in parallel and returns one result per id, in order. Non-local members get their CLI probe;
 *  local members get `deps.readiness` (or, absent, the CLI probe as before). With `privateEndpoint` every id is local:
 *  readiness, else the injected `localOllama.verify`, else the fail-closed doctor. It never falls back to real HTTP. */
export async function checkMembers(
  ids: string[], deps: Pick<RunDeps, "doctor" | "readiness" | "localOllama">, signal: AbortSignal, privateEndpoint?: OllamaEndpoint,
): Promise<MemberCheck[]> {
  const byId = new Map<string, MemberCheck>();
  const probe = async (list: string[]) => { if (list.length) for (const r of await deps.doctor(list, signal)) byId.set(r.memberId, r); };
  if (privateEndpoint) {
    const ep = privateEndpoint;
    if (deps.readiness) for (const c of await deps.readiness(ids, { signal, privateEndpoint: ep })) byId.set(c.memberId, fromCheck(c));
    else if (deps.localOllama) {
      let msg: string | undefined;
      try { await deps.localOllama.verify(ep, ids.map((id) => LOCAL_ONLY_MODELS[id].model), signal); } catch (e) { msg = (e as Error).message; }
      for (const id of ids) {
        const tag = LOCAL_ONLY_MODELS[id].model;
        byId.set(id, fromCheck({ memberId: id, tag, private: true, endpoint: `http://${ep.host}:${ep.port}`, daemon: "reachable", install: msg ? "unknown" : "installed", ready: !msg, ...(msg ? { reason: msg } : {}) }));
      }
    } else await probe(ids);
  } else {
    const r = await checkOrdinaryMembers(ids, { doctor: deps.doctor, readiness: deps.readiness }, signal);
    if (r.status === "checked") return r.checks;
    if (r.status === "config_invalid") throw new Error(r.message);
    return ids.map((id) => ({ memberId: id, ok: false, error: "cancelled" }));
  }
  return ids.map((id) => byId.get(id) ?? { memberId: id, ok: false, error: "unavailable" });
}

export type Preflight =
  | { usable: string[]; skippedMembers: SkippedMember[]; roster: CouncilMember[]; /** Local readiness rows (no probes beyond the preflight's own). */ readiness: LocalCheck[] }
  | { aborted: true }
  /** `config`: an invalid OLLAMA_HOST. `pin`: a local-only workspace's pinned models could not be verified (no usable roster, not a refusal). */
  | { error: string; config?: true; pin?: true };

/** Which members can run, and their roster. Local-only verifies loopback Ollama over HTTP (no CLI probe);
 *  otherwise the CLIs are probed. `usable` is empty when none can run. `rosterCwd` is where member CLIs start. */
export async function preflight(
  members: string[], localEndpoint: OllamaEndpoint | undefined, effort: Effort, signal: AbortSignal,
  deps: Pick<RunDeps, "doctor" | "readiness" | "roster" | "localOllama">, rosterCwd?: string,
): Promise<Preflight> {
  if (localEndpoint) {
    const lo = deps.localOllama ?? { verify: verifyLocalOllama, roster: localOnlyRoster };
    try { await lo.verify(localEndpoint, members.map((id) => LOCAL_ONLY_MODELS[id].model), signal); }
    catch (e) {
      if (signal.aborted) return { aborted: true };
      return { error: `Workspace policy could not verify local Ollama (${(e as Error).message})`, pin: true };
    }
    const usable = [...new Set(members)];
    return { usable, skippedMembers: [], roster: lo.roster(usable, localEndpoint), readiness: [] };
  }
  // An invalid OLLAMA_HOST is a configuration problem, not a policy refusal: callers map `config` to its own code.
  const r = await checkOrdinaryMembers(members, { doctor: deps.doctor, readiness: deps.readiness }, signal);
  if (r.status === "config_invalid") return { error: r.message, config: true };
  if (r.status === "aborted") return { aborted: true };
  const usable = r.usableMembers;
  return { usable, skippedMembers: r.skippedMembers, roster: usable.length ? deps.roster(usable, effort, rosterCwd) : [], readiness: r.localChecks };
}
