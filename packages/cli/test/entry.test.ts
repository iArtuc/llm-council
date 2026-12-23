import { describe, it, expect } from "vitest";
import { shouldRunInteractive } from "../src/interactive/entry.js";

describe("shouldRunInteractive", () => {
  it("is true only for bare argv on a TTY", () => {
    expect(shouldRunInteractive([], true)).toBe(true);
  });
  it("is false when any argument is present (preserves one-shot)", () => {
    expect(shouldRunInteractive(["ask", "hi"], true)).toBe(false);
    expect(shouldRunInteractive(["--json"], true)).toBe(false);
    expect(shouldRunInteractive(["doctor"], true)).toBe(false);
    expect(shouldRunInteractive(["a question"], true)).toBe(false);
  });
  it("is false when stdin is piped (not a TTY)", () => {
    expect(shouldRunInteractive([], false)).toBe(false);
  });
});
