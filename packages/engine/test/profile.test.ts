import { describe, it, expect } from "vitest";
import { validateProfileName, isValidProfile } from "../src/profile.js";

describe("validateProfileName", () => {
  it("accepts lowercase alphanumeric, hyphen, underscore", () => {
    expect(validateProfileName("quick-ask")).toBe(true);
    expect(validateProfileName("rev_2")).toBe(true);
    expect(validateProfileName("abc123")).toBe(true);
  });
  it("rejects empty, uppercase, spaces, and path traversal", () => {
    expect(validateProfileName("")).toBe(false);
    expect(validateProfileName("Quick")).toBe(false);
    expect(validateProfileName("a b")).toBe(false);
    expect(validateProfileName("../etc")).toBe(false);
    expect(validateProfileName("a/b")).toBe(false);
    expect(validateProfileName(".")).toBe(false);
    expect(validateProfileName("..")).toBe(false);
  });
});

describe("isValidProfile", () => {
  it("accepts a minimal profile (name + savedAt only)", () => {
    expect(isValidProfile({ name: "x", savedAt: "2026-06-18T00:00:00.000Z" })).toBe(true);
  });
  it("accepts a fully-specified profile", () => {
    expect(isValidProfile({
      name: "x", savedAt: "2026-06-18T00:00:00.000Z",
      mode: "ask", effort: "medium", members: ["claude", "codex"],
      rounds: "auto", chairman: { mode: "fixed", id: "claude" },
    })).toBe(true);
  });
  it("rejects non-objects and missing required fields", () => {
    expect(isValidProfile(null)).toBe(false);
    expect(isValidProfile("nope")).toBe(false);
    expect(isValidProfile({ name: "x" })).toBe(false);          // no savedAt
    expect(isValidProfile({ savedAt: "2026" })).toBe(false);    // no name
    expect(isValidProfile({ name: 1, savedAt: "2026" })).toBe(false); // wrong type
  });
});

describe("isValidProfile optional fields", () => {
  const ok = { name: "x", savedAt: "t" };
  it("rejects wrong-typed optional fields", () => {
    for (const bad of [
      { members: "claude" }, { members: [1] }, { rounds: "2" }, { rounds: 1.5 }, { chairman: "claude" },
      { chairman: { mode: "fixed" } }, { quick: "yes" }, { deadline: "90" }, { mode: 3 }, { effort: ["low"] },
    ]) expect(isValidProfile({ ...ok, ...bad })).toBe(false);
  });
  it("accepts quick and deadline", () => {
    expect(isValidProfile({ ...ok, quick: true, deadline: 90, rounds: 0, chairman: { mode: "voted" } })).toBe(true);
  });
});
