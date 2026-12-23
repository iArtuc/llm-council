import { MAX_ACTIVE_RUNS } from "@council/engine";

export type RunState = "active" | "cancelling" | "terminal";
export type CancelReason = "user" | "orphan";
type Sink = (id: number, event: unknown) => boolean;

interface Subscriber { sink: Sink; cursor: number; paused: boolean; closed: boolean }

export interface Run {
  readonly id: string;
  readonly abort: AbortController;
  state: RunState;
  /** The winning abort reason; set by the first transition out of `active`. */
  reason?: CancelReason;
  /** Id of the terminal `done` frame, once committed. */
  doneId?: number;
  buffer: Array<{ id: number; event: unknown }>;
  subs: Set<Subscriber>;
  orphanTimer?: NodeJS.Timeout;
  /** The client's start token, so Cancel works before the client has read the run id. */
  startToken?: string;
}

/** A run nobody has watched for this long is aborted, so a closed tab stops spending quota. */
export const ORPHAN_ABORT_MS = 5 * 60_000;
/** Client start tokens: 32 lowercase hex characters. */
export const START_TOKEN_RE = /^[0-9a-f]{32}$/;
const MAX_CANCELLED_STARTS = 1024;

/** One registry per app: runs, their event buffers, the abort race and capacity. */
export function createRunRegistry({ orphanMs = ORPHAN_ABORT_MS, retentionMs = 5 * 60_000 } = {}) {
  const runs = new Map<string, Run>();
  const reservations = new Set<object>();
  const cancelledStarts = new Set<string>(); // start tokens cancelled before their run was registered

  const live = () => [...runs.values()].filter((r) => r.state !== "terminal").length;
  const full = () => live() + reservations.size >= MAX_ACTIVE_RUNS;

  function startCancel(run: Run, reason: CancelReason) {
    if (run.state !== "active") return;
    run.state = "cancelling";
    run.reason = reason;
    clearTimeout(run.orphanTimer);
    run.abort.abort();
  }

  function armOrphan(run: Run) {
    clearTimeout(run.orphanTimer);
    run.orphanTimer = setTimeout(() => startCancel(run, "orphan"), orphanMs);
    run.orphanTimer.unref();
  }

  function pump(run: Run, sub: Subscriber) {
    while (!sub.closed && !sub.paused && sub.cursor < run.buffer.length) {
      const { id, event } = run.buffer[sub.cursor++]; // ids are contiguous from 1
      if (sub.sink(id, event) === false) sub.paused = true;
    }
  }

  function push(run: Run, event: unknown) {
    run.buffer.push({ id: run.buffer.length + 1, event });
    for (const sub of [...run.subs]) pump(run, sub);
  }

  return {
    full,
    /** Hold a capacity slot across the preflight `await`; null when at capacity. */
    reserve(): object | null {
      if (full()) return null;
      const token = {};
      reservations.add(token);
      return token;
    },
    release(token: object) { reservations.delete(token); },
    /** Convert a reservation into a run; synchronous, so no capacity gap. */
    create(token: object, startToken?: string): Run {
      reservations.delete(token);
      const run: Run = { id: `run-${crypto.randomUUID()}`, abort: new AbortController(), state: "active", buffer: [], subs: new Set(), startToken };
      runs.set(run.id, run);
      armOrphan(run); // the client has not subscribed yet
      return run;
    },
    get: (id: string) => runs.get(id),
    activeCount: live,
    append(run: Run, event: unknown) { if (run.state !== "terminal") push(run, event); },
    /** Append the single `done`, free capacity, start retention, then notify subscribers. */
    commit(run: Run, done: unknown) {
      if (run.state === "terminal") return;
      run.state = "terminal";
      run.doneId = run.buffer.length + 1;
      clearTimeout(run.orphanTimer);
      const t = setTimeout(() => runs.delete(run.id), retentionMs);
      t.unref();
      push(run, done);
    },
    /** First synchronous transition out of `active` wins; later calls only report. */
    cancel(id: string, reason: CancelReason): { status: "cancelling"; reason: CancelReason } | { status: "done" } | undefined {
      const run = runs.get(id);
      if (!run) return undefined;
      startCancel(run, reason);
      return run.state === "terminal" ? { status: "done" } : { status: "cancelling", reason: run.reason! };
    },
    /** Cancel the run started with this token, or remember the token so its later start is refused. */
    cancelStart(startToken: string) {
      const run = [...runs.values()].find((r) => r.startToken === startToken);
      if (run) return startCancel(run, "user");
      if (cancelledStarts.size >= MAX_CANCELLED_STARTS) cancelledStarts.delete(cancelledStarts.values().next().value!); // drop the oldest
      cancelledStarts.add(startToken);
      setTimeout(() => cancelledStarts.delete(startToken), retentionMs).unref();
    },
    startCancelled: (startToken: string) => cancelledStarts.has(startToken),
    /** Replay buffered ids above `cursor`, then follow appends. The returned function unsubscribes (once); `.resume` continues after backpressure. */
    subscribe(run: Run, cursor: number, sink: Sink) {
      const sub: Subscriber = { sink, cursor, paused: false, closed: false };
      run.subs.add(sub);
      clearTimeout(run.orphanTimer);
      const unsubscribe = () => {
        if (sub.closed) return;
        sub.closed = true;
        run.subs.delete(sub);
        if (run.subs.size === 0 && run.state === "active") armOrphan(run);
      };
      pump(run, sub);
      return Object.assign(unsubscribe, { resume: () => { sub.paused = false; pump(run, sub); } });
    },
  };
}

export type RunRegistry = ReturnType<typeof createRunRegistry>;
