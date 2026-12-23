import { describe, it, expect } from "vitest";
import { fmtElapsed, formatHeartbeat } from "../src/heartbeat.js";

describe("fmtElapsed", () => {
  it("formats sub-minute as seconds", () => {
    expect(fmtElapsed(0)).toBe("0s");
    expect(fmtElapsed(5_000)).toBe("5s");
    expect(fmtElapsed(59_400)).toBe("59s");
  });
  it("formats minutes with zero-padded seconds", () => {
    expect(fmtElapsed(60_000)).toBe("1m00s");
    expect(fmtElapsed(72_000)).toBe("1m12s");
    expect(fmtElapsed(125_000)).toBe("2m05s");
  });
});

describe("formatHeartbeat", () => {
  it("renders name, elapsed, and an approximate char count", () => {
    expect(formatHeartbeat("local-qwen", 72_000, 3_400)).toBe("· still working: local-qwen (1m12s, ~3.4k chars)");
    expect(formatHeartbeat("local-qwen", 25_000, 240)).toBe("· still working: local-qwen (25s, ~240 chars)");
  });
});
