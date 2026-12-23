import { AskOptions, CouncilMember, MemberError } from "./types.js";
import type { MemberTimeouts } from "./types.js";
import { MEMBER_FIRST_OUTPUT_GRACE_MS, MEMBER_IDLE_TIMEOUT_MS } from "./config.js";

/** Resolve a MemberTimeouts to concrete windows, applying the engine defaults.
 *  Single source of truth shared by runMember and the member_start event fields. */
export function resolveTimeouts(t: MemberTimeouts): { firstOutputGraceMs: number; idleMs: number; hardCeilingMs: number } {
  return {
    firstOutputGraceMs: t.firstOutputGraceMs ?? MEMBER_FIRST_OUTPUT_GRACE_MS,
    idleMs: t.idleMs ?? MEMBER_IDLE_TIMEOUT_MS,
    hardCeilingMs: t.hardCeilingMs,
  };
}

/**
 * Drive one adapter call to completion under three timeout windows:
 *  - no-output grace: max time before the FIRST chunk (covers buffering CLIs); an
 *    empty-string chunk is a heartbeat that restarts this window without being output;
 *  - idle: max time BETWEEN chunks, reset on every chunk (protects steady streamers);
 *  - hard ceiling: absolute wall-clock cap, never reset.
 * The earliest window to fire aborts the call. Streams chunks to onChunk and
 * returns the accumulated text. Normalizes failures into MemberError.
 *
 * @param externalSignal - Optional external AbortSignal. If it aborts, the call
 *   surfaces as MemberError("cancelled"); cancel always wins over an internal timeout.
 */
export async function runMember(
  member: CouncilMember,
  prompt: string,
  timeouts: MemberTimeouts,
  onChunk?: (chunk: string) => void,
  externalSignal?: AbortSignal,
  askOpts?: AskOptions,
  /** Stage cutoff (answer stage): aborting it ends the call as a "cutoff" timeout, or "cancelled" if still queued for a spawn slot. */
  cutoffSignal?: AbortSignal,
): Promise<string> {
  // Never dispatch once the run is cancelled: a call on an aborted signal could only end "cancelled" anyway.
  if (externalSignal?.aborted) throw new MemberError(member.id, "cancelled", "cancelled");
  const { firstOutputGraceMs: graceMs, idleMs } = resolveTimeouts(timeouts);
  const controller = new AbortController();
  let reason: "no-output" | "idle" | "ceiling" | "cutoff" | null = null;
  let spawned = !member.reportsSpawn;

  let ceiling: NodeJS.Timeout | undefined;
  let activity: NodeJS.Timeout | undefined;
  const armTimers = () => {
    ceiling = setTimeout(() => { reason ??= "ceiling"; controller.abort(); }, timeouts.hardCeilingMs);
    activity = setTimeout(() => { reason ??= "no-output"; controller.abort(); }, graceMs);
  };
  // A member that reports its spawn is timed from then: a spawn-slot wait is not its fault.
  if (member.reportsSpawn) {
    const outer = askOpts?.onSpawn;
    askOpts = { ...askOpts, onSpawn: () => { spawned = true; armTimers(); outer?.(); } };
  } else {
    armTimers();
  }

  let externalListener: (() => void) | undefined;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalListener = () => controller.abort();
      externalSignal.addEventListener("abort", externalListener);
    }
  }

  let cutoffListener: (() => void) | undefined;
  if (cutoffSignal) {
    cutoffListener = () => { reason ??= "cutoff"; controller.abort(); };
    if (cutoffSignal.aborted) cutoffListener();
    else cutoffSignal.addEventListener("abort", cutoffListener);
  }

  const timeoutError = (raw: string): MemberError => {
    const sub = reason ?? "ceiling";
    // Still waiting for a spawn slot at the cutoff: nothing ran, so it is the queued contract.
    if (sub === "cutoff") {
      return spawned
        ? new MemberError(member.id, "timeout", "cut off at the answer deadline", raw, "cutoff")
        : new MemberError(member.id, "cancelled", "cancelled");
    }
    const detail =
      sub === "idle" ? `no output for ${idleMs}ms`
      : sub === "ceiling" ? `exceeded ${timeouts.hardCeilingMs}ms ceiling`
      : `no output after ${graceMs}ms`;
    return new MemberError(member.id, "timeout", `timed out (${detail})`, raw, sub);
  };

  // Cancel wins, but keeps the member's own timeout if it fired first (still cleaning up when the cancel came).
  const cancelled = () => new MemberError(member.id, "cancelled", "cancelled", "", reason && reason !== "cutoff" ? reason : undefined);

  let acc = "";
  try {
    for await (const chunk of member.ask(prompt, controller.signal, askOpts)) {
      clearTimeout(activity);
      if (chunk === "" && acc === "") {
        // Heartbeat before any output (e.g. a codex JSON event): the CLI is alive, so
        // restart the grace window rather than switching to the shorter idle one.
        activity = setTimeout(() => { reason ??= "no-output"; controller.abort(); }, graceMs);
        continue;
      }
      // Any other chunk (even whitespace or a later heartbeat) counts as activity: re-arm idle.
      activity = setTimeout(() => { reason ??= "idle"; controller.abort(); }, idleMs);
      if (chunk === "") continue;
      acc += chunk;
      onChunk?.(chunk);
    }
  } catch (err) {
    // External cancel wins, regardless of what the adapter reported.
    if (externalSignal?.aborted) throw cancelled();
    if (controller.signal.aborted) {
      const raw = err instanceof MemberError ? err.raw : "";
      throw timeoutError(raw);
    }
    if (err instanceof MemberError) throw err;
    throw new MemberError(member.id, "exit", String((err as Error)?.message ?? err));
  } finally {
    clearTimeout(ceiling);
    clearTimeout(activity);
    if (externalSignal && externalListener) {
      externalSignal.removeEventListener("abort", externalListener);
    }
    if (cutoffSignal && cutoffListener) cutoffSignal.removeEventListener("abort", cutoffListener);
  }

  // Ceiling guarantee: the iterator returned normally but a timer already aborted
  // (e.g. an adapter that ignored controller.signal). Still classify as timeout.
  if (controller.signal.aborted) {
    if (externalSignal?.aborted) throw cancelled();
    throw timeoutError("");
  }
  if (acc.trim().length === 0) {
    throw new MemberError(member.id, "empty", "produced no output");
  }
  return acc;
}
