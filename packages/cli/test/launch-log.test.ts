import { describe, it, expect } from "vitest";
import { check, summarize, type LaunchLine } from "./helpers/launch-log.js";

const line = (start: number, end: number, watchdogKill = false): LaunchLine => ({ file: "x", pid: 1, start, end, code: 0, signal: null, watchdogKill });

describe("launch log", () => {
  it("counts launches, peak overlap and watchdog kills", () => {
    const s = summarize([line(0, 10), line(5, 15), line(12, 20)]);
    expect(s).toEqual({ count: 3, peak: 2, watchdogKills: 0 });
    expect(() => check(s)).not.toThrow();
    const three = summarize([line(0, 10), line(1, 11), line(2, 12)]);
    expect(three.peak).toBe(3);
    expect(() => check(three)).toThrow(/peak concurrency 3/);
    const many = summarize(Array.from({ length: 16 }, (_, i) => line(i * 10, i * 10 + 5)));
    expect(() => check(many)).toThrow(/16 children.*cap of 15/);
    expect(() => check(summarize([line(0, 1, true)]))).toThrow(/watchdog/);
    expect(summarize([line(0, 10), line(10, 20)]).peak).toBe(1); // back to back is not concurrent
  });
});
