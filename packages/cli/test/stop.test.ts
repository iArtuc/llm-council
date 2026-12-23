import { describe, it, expect, afterEach } from "vitest";
import { installStopHandlers } from "../src/stop.js";

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); process.exitCode = undefined; });

describe("installStopHandlers", () => {
  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("%s aborts the run and sets exit code %i", (sig, code) => {
    const controller = new AbortController();
    dispose = installStopHandlers(controller);
    process.emit(sig, sig);
    expect(controller.signal.aborted).toBe(true);
    expect(process.exitCode).toBe(code);
  });

  it("dispose removes the handlers", () => {
    const controller = new AbortController();
    const before = process.listenerCount("SIGHUP");
    installStopHandlers(controller)();
    expect(process.listenerCount("SIGHUP")).toBe(before);
  });
});
