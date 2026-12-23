import { describe, it, expect, vi, afterEach } from "vitest";
import { exitWhenDone } from "../src/cli-process.js";

afterEach(() => vi.restoreAllMocks());

const settle = () => new Promise((r) => setTimeout(r, 10));

describe("cli-process", () => {
  it("runs the entry tail", async () => {
    const order: string[] = [];
    const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => { order.push(`exit ${c}`); }) as never);
    vi.spyOn(process.stdout, "write").mockImplementation(((_s: string, cb?: () => void) => { order.push("stdout"); cb?.(); return true; }) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(((_s: string, cb?: () => void) => { order.push("stderr"); cb?.(); return true; }) as never);
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});

    exitWhenDone(Promise.resolve(undefined)); exitWhenDone(Promise.resolve(0));
    await settle();
    expect(exit).not.toHaveBeenCalled();

    exitWhenDone(Promise.resolve(3));
    await settle();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["stdout", "stderr", "exit 3"]);

    exit.mockClear();
    const boom = new Error("boom");
    exitWhenDone(Promise.reject(boom));
    await settle();
    expect(errLog).toHaveBeenCalledWith(boom);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
