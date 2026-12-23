import { describe, it, expect } from "vitest";
import {
  MEMBER_FIRST_OUTPUT_GRACE_MS,
  MEMBER_IDLE_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULTS,
  defaultChairReserveSec,
} from "../src/index.js";

describe("timeout config invariants", () => {
  it("exposes the tiered-timeout windows", () => {
    expect(MEMBER_FIRST_OUTPUT_GRACE_MS).toBe(300_000);
    expect(MEMBER_IDLE_TIMEOUT_MS).toBe(90_000);
  });

  it("default ceiling and bounds are ordered sensibly", () => {
    // idle < grace <= default ceiling <= max; min <= default
    expect(MEMBER_IDLE_TIMEOUT_MS).toBeLessThan(MEMBER_FIRST_OUTPUT_GRACE_MS);
    expect(MEMBER_FIRST_OUTPUT_GRACE_MS).toBeLessThanOrEqual(DEFAULTS.timeoutMs);
    expect(DEFAULTS.timeoutMs).toBe(1_200_000);
    expect(MAX_TIMEOUT_MS).toBe(3_600_000);
    expect(MIN_TIMEOUT_MS).toBeLessThanOrEqual(DEFAULTS.timeoutMs);
    expect(DEFAULTS.timeoutMs).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
  });
});

describe("defaultChairReserveSec", () => {
  it.each([[120, 30], [10, 5], [60, 15], [20, 10], [3600, 60]])("D=%i -> %i", (d, r) => {
    expect(defaultChairReserveSec(d)).toBe(r);
  });
});
