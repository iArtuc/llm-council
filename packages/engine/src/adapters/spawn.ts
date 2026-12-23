import { spawn } from "node:child_process";
import { MemberError, MemberId } from "../types.js";
import { makeLineRenderer, stripAnsi } from "./sanitize.js";
import { MAX_CONCURRENT_SPAWNS } from "../config.js";

const STDERR_TAIL_CHARS = 8192;

// Module-level semaphore limiting concurrent child processes.
let _semaphoreSlots = MAX_CONCURRENT_SPAWNS;
const _semaphoreQueue: Array<() => void> = [];

/** Resolves true once a slot is held, or false if `signal` aborts first (no slot taken). */
function semaphoreAcquire(signal: AbortSignal): Promise<boolean> {
  if (_semaphoreSlots > 0) {
    _semaphoreSlots--;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const waiter = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    };
    const onAbort = () => {
      // Leave the queue so the abandoned waiter never swallows a released slot.
      const i = _semaphoreQueue.indexOf(waiter);
      if (i >= 0) _semaphoreQueue.splice(i, 1);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    _semaphoreQueue.push(waiter);
  });
}

function semaphoreRelease(): void {
  const next = _semaphoreQueue.shift();
  if (next) {
    next();
  } else {
    _semaphoreSlots++;
  }
}

// Live member process groups, so a hard exit (second Ctrl-C) can't orphan them.
const _livePids = new Set<number>();

/** SIGKILL every live member process group. Sync, so it is safe in an "exit" handler. */
export function killAllMembers(): void {
  for (const pid of _livePids) {
    try { process.kill(-pid, "SIGKILL"); } catch {/* already gone */}
  }
}
process.on("exit", killAllMembers);

function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch { return false; }
}

// Exposed for testing only — do not use in production code.
export function _resetSemaphore(cap: number = MAX_CONCURRENT_SPAWNS): void {
  _semaphoreSlots = cap;
  _semaphoreQueue.length = 0;
}

/**
 * Spawn a CLI in its own process group and stream stdout as clean text chunks.
 * stdout is decoded as UTF-8 (multi-byte safe) and run through a terminal
 * line-renderer that applies cursor redraws and strips ANSI noise some CLIs
 * (e.g. `ollama`) emit even when piped.
 * On abort: SIGTERM the group, then SIGKILL after a grace period.
 * On nonzero exit (or spawn error): throw MemberError(exit) with stderr in `raw`.
 * A module-level semaphore caps concurrent spawns at MAX_CONCURRENT_SPAWNS.
 */
export async function* spawnStream(
  memberId: MemberId,
  cmd: string,
  args: string[],
  signal: AbortSignal,
  input?: string,
  onSpawn?: () => void,
  cwd?: string,
): AsyncIterable<string> {
  if (signal.aborted) throw new MemberError(memberId, "cancelled", "aborted before start");

  if (!(await semaphoreAcquire(signal))) throw new MemberError(memberId, "cancelled", "aborted while queued");

  // Semaphore acquired — must release exactly once regardless of how we exit.
  try {
    // An abort while queued already fired, so a listener added after spawn would never run.
    if (signal.aborted) throw new MemberError(memberId, "cancelled", "aborted while queued");
    onSpawn?.();
    if (signal.aborted) throw new MemberError(memberId, "cancelled", "aborted while queued"); // aborted from onSpawn
    const child = spawn(cmd, args, { detached: true, stdio: ["pipe", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
    if (child.pid) _livePids.add(child.pid);
    let stderr = "";
    let killTimer: NodeJS.Timeout | undefined;
    const render = makeLineRenderer();

    const onAbort = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {/* already gone */}
      killTimer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {/* gone */}
        if (child.pid) _livePids.delete(child.pid);
      }, 2000);
      killTimer.unref(); // never delays exit: the exit hook SIGKILLs groups still in _livePids
    };
    signal.addEventListener("abort", onAbort);

    // A CLI that exits before reading stdin makes the write fail with EPIPE; its exit code reports the failure.
    child.stdin.on("error", () => {});
    if (input) child.stdin.write(input);
    child.stdin.end();
    child.stderr.setEncoding("utf8");
    // Keep only the tail: stderr lands in transcripts (`raw`) and a chatty CLI could bloat saved runs.
    child.stderr.on("data", (d: string) => (stderr = (stderr + d).slice(-STDERR_TAIL_CHARS)));

    const queue: string[] = [];
    let resolveNext: (() => void) | null = null;
    let ended = false;
    let exitErr: MemberError | null = null;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      const clean = render.push(d);
      if (clean) {
        queue.push(clean);
        resolveNext?.();
      }
    });
    // Spawn failures (e.g. ENOENT when the CLI is not installed) come via "error".
    child.on("error", (err) => {
      if (!exitErr) exitErr = new MemberError(memberId, "exit", `spawn failed: ${err.message}`, stripAnsi(stderr));
      ended = true;
      resolveNext?.();
    });
    child.on("close", (code, sig) => {
      // After an abort, a helper that ignored SIGTERM may outlive the CLI: keep the group
      // tracked (and its SIGKILL pending) while any member of it is still alive.
      if (child.pid && signal.aborted && groupAlive(child.pid)) {
        // No pending SIGKILL (the iterator was closed before the abort): kill the rest now.
        if (!killTimer) {
          try { process.kill(-child.pid, "SIGKILL"); } catch {/* gone */}
          _livePids.delete(child.pid);
        }
      } else if (child.pid) {
        _livePids.delete(child.pid);
        clearTimeout(killTimer);
      }
      const tail = render.flush();
      if (tail) queue.push(tail);
      if (!exitErr) {
        if (signal.aborted) {
          exitErr = new MemberError(memberId, "cancelled", "aborted", stripAnsi(stderr));
        } else if (code !== 0) {
          exitErr = new MemberError(memberId, "exit", `exit ${code}${sig ? `/${sig}` : ""}`, stripAnsi(stderr));
        }
      }
      ended = true;
      resolveNext?.();
    });

    try {
      while (true) {
        if (queue.length) {
          yield queue.shift()!;
          continue;
        }
        if (ended) break;
        await new Promise<void>((r) => (resolveNext = r));
        resolveNext = null;
      }
      if (exitErr) throw exitErr;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (killTimer && !signal.aborted) clearTimeout(killTimer); // an aborted group's SIGKILL stays pending (see close)
    }
  } finally {
    semaphoreRelease();
  }
}
