import { spawn } from "node:child_process";
import { MemberId } from "./types.js";
import { DOCTOR_TIMEOUT_MS, OLLAMA_VERIFY_TIMEOUT_MS } from "./config.js";
import { localModelTag } from "./registry.js";
import type { SkippedMember } from "./outcome.js";
import {
  checkPrivateModels, fetchInstalledTags, guardRealEndpoint, LOCAL_ONLY_MODELS, parseOllamaCliHost, tagInstalled,
  localCheckLine, LocalCheck, OllamaEndpoint,
} from "./adapters/ollama-http.js";

/** How to probe each member's CLI. `cmd` may differ from the member id (e.g. local -> ollama). */
const CHECK: Record<string, { cmd: string; args: string[] }> = {
  claude: { cmd: "claude", args: ["--version"] },
  codex: { cmd: "codex", args: ["--version"] },
  gemini: { cmd: "agy", args: ["--version"] },
  "local-qwen": { cmd: "ollama", args: ["--version"] },
  "local-deepseek": { cmd: "ollama", args: ["--version"] },
  "local-gemma": { cmd: "ollama", args: ["--version"] },
};

export interface DoctorResult {
  memberId: MemberId;
  ok: boolean;
  version?: string;
  error?: string;
}

function run(cmd: string, args: string[], signal: AbortSignal | undefined, timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    // Node kills the probe on abort or timeout; SIGKILL since a version probe needs no cleanup.
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env, signal, timeout: timeoutMs, killSignal: "SIGKILL" });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", (err) => resolve({ code: 127, out: err.name === "AbortError" ? "cancelled" : "not found" }));
    child.on("close", (code, sig) => {
      if (signal?.aborted) resolve({ code: 1, out: "cancelled" }); // no-op if "error" already resolved
      else if (code === null && sig) resolve({ code: 1, out: `timed out after ${timeoutMs}ms` });
      else resolve({ code: code ?? 1, out: out.trim() });
    });
  });
}

/** Check that each member's CLI responds. Scoped to the given roster. Each probe is
 *  killed after `timeoutMs`, or as soon as `signal` aborts. */
export async function doctor(
  ids: MemberId[],
  { signal, timeoutMs = DOCTOR_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DoctorResult[]> {
  return Promise.all(
    ids.map(async (id) => {
      const check = CHECK[id];
      if (!check) return { memberId: id, ok: false, error: "unknown member" };
      const { code, out } = await run(check.cmd, check.args, signal, timeoutMs);
      return code === 0
        ? { memberId: id, ok: true, version: out.split("\n")[0] }
        : { memberId: id, ok: false, error: out || `exit ${code}` };
    }),
  );
}

/** Readiness of local members without generating: tag resolved, daemon reachable, model installed.
 *  Ordinary path (no `privateEndpoint`): `ollama --version` plus one `GET /api/tags` at the CLI's `OLLAMA_HOST`.
 *  Private path: loopback `/api/status` and `/api/show` only, no CLI. Results follow the order of `ids`. */
export async function checkLocalReadiness(
  ids: MemberId[],
  { signal, privateEndpoint, env = process.env, budgetMs = OLLAMA_VERIFY_TIMEOUT_MS, versionTimeoutMs = DOCTOR_TIMEOUT_MS }:
    { signal?: AbortSignal; privateEndpoint?: OllamaEndpoint; env?: NodeJS.ProcessEnv; budgetMs?: number; versionTimeoutMs?: number } = {},
): Promise<LocalCheck[]> {
  if (privateEndpoint) {
    return checkPrivateModels(privateEndpoint, ids.map((id) => {
      const spec = LOCAL_ONLY_MODELS[id];
      if (!spec) throw new Error(`${id} is not a local member`);
      return { memberId: id, tag: spec.model };
    }), signal, budgetMs);
  }
  const tags = ids.map((id) => {
    const tag = localModelTag(id, env);
    if (!tag) throw new Error(`${id} is not a local member`);
    return tag;
  });
  const ep = parseOllamaCliHost(env.OLLAMA_HOST);
  guardRealEndpoint(ep.host, ep.port);
  const [cli, inv] = await Promise.all([
    run("ollama", ["--version"], signal, versionTimeoutMs, env),
    fetchInstalledTags(ep, signal, budgetMs),
  ]);
  return ids.map((memberId, i): LocalCheck => {
    const tag = tags[i];
    const install = inv.models ? (tagInstalled(inv.models, tag) ? "installed" : "missing") : "unknown";
    const reasons = [
      ...(inv.models ? (install === "missing" ? ["not in /api/tags"] : []) : [inv.reason ?? "unknown"]),
      ...(cli.code === 0 ? [] : [`ollama CLI: ${cli.out || `exit ${cli.code}`}`]),
    ];
    return {
      memberId, tag, private: false, endpoint: ep.url, cli: cli.code === 0 ? "ok" : "missing",
      daemon: inv.reached ? "reachable" : "unreachable", install, ready: cli.code === 0 && install === "installed",
      ...(reasons.length ? { reason: reasons.join("; ") } : {}),
    };
  });
}

export const isLocalId = (id: string): boolean => localModelTag(id) !== undefined;

/** One member's check: `error` is the reason line without the member id; `check` is set for readiness results. */
export type MemberCheck = DoctorResult & { check?: LocalCheck };

/** A `localCheckLine` without its leading member id. */
export const afterId = (c: LocalCheck): string => localCheckLine(c).slice(c.memberId.length + 1);
export const fromCheck = (c: LocalCheck): MemberCheck => ({ memberId: c.memberId, ok: c.ready, ...(c.ready ? {} : { error: afterId(c) }), check: c });

/** The ordinary `OLLAMA_HOST` must parse whenever a local member is selected; the message, or undefined. */
export function ordinaryHostError(ids: string[]): string | undefined {
  if (!ids.some(isLocalId)) return undefined;
  try { parseOllamaCliHost(process.env.OLLAMA_HOST); return undefined; } catch (e) { return (e as Error).message; }
}

export interface OrdinaryDeps {
  doctor(ids: string[], signal: AbortSignal): Promise<DoctorResult[]>;
  readiness?(ids: string[], opts: { signal?: AbortSignal }): Promise<LocalCheck[]>;
}

export type OrdinaryCheck =
  | { status: "checked"; checks: MemberCheck[]; usableMembers: string[]; skippedMembers: SkippedMember[]; localChecks: LocalCheck[] }
  | { status: "config_invalid"; message: string }
  | { status: "aborted" };

/** The one readiness check before an ordinary (non-private) dispatch: first-occurrence dedupe, hosted version probes and one
 *  local readiness batch in parallel. Zero usable members is a valid `checked` result; a probe that throws propagates. */
export async function checkOrdinaryMembers(ids: string[], deps: OrdinaryDeps, signal: AbortSignal): Promise<OrdinaryCheck> {
  const list = [...new Set(ids)];
  if (deps.readiness) { const message = ordinaryHostError(list); if (message) return { status: "config_invalid", message }; }
  if (signal.aborted) return { status: "aborted" };
  const byId = new Map<string, MemberCheck>();
  const probe = async (l: string[]) => { if (l.length) for (const r of await deps.doctor(l, signal)) byId.set(r.memberId, r); };
  if (deps.readiness) {
    const local = list.filter(isLocalId);
    await Promise.all([
      probe(list.filter((id) => !isLocalId(id))),
      local.length ? deps.readiness(local, { signal }).then((cs) => cs.forEach((c) => byId.set(c.memberId, fromCheck(c)))) : undefined,
    ]);
  } else await probe(list);
  if (signal.aborted) return { status: "aborted" };
  const checks = list.map((id) => byId.get(id) ?? { memberId: id, ok: false, error: "unavailable" });
  return {
    status: "checked", checks,
    usableMembers: checks.filter((c) => c.ok).map((c) => c.memberId),
    skippedMembers: checks.filter((c) => !c.ok).map((c) => ({ memberId: c.memberId, reason: c.error ?? "unavailable" })),
    localChecks: checks.flatMap((c) => (c.check ? [c.check] : [])),
  };
}
