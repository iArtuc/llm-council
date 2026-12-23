import { vi } from "vitest";

/** Awaits `p` while stepping fake timers forward, so a run that waits on a long setTimeout (a deadline, a
 *  slow member) finishes at once. Only setTimeout/clearTimeout are faked, so real I/O in between still flows. */
export async function withVirtualTime<T>(run: () => Promise<T>, stepMs = 250): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let done = false;
    const p = run().finally(() => { done = true; });
    while (!done) {
      await vi.advanceTimersByTimeAsync(stepMs);
      await new Promise((r) => setImmediate(r));
    }
    return await p;
  } finally { vi.useRealTimers(); }
}
