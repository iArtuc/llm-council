import { describe, it, expect } from "vitest";
import { resolveArtifact, validateArtifactSize } from "../src/artifact.js";

describe("resolveArtifact", () => {
  it("prefers file content over stdin", () => {
    expect(resolveArtifact({ fileContent: "F", stdinContent: "S" })).toBe("F");
  });
  it("uses stdin when no file", () => {
    expect(resolveArtifact({ stdinContent: "S" })).toBe("S");
  });
  it("treats empty/whitespace stdin as no artifact", () => {
    expect(resolveArtifact({ stdinContent: "   \n" })).toBeUndefined();
  });
  it("returns undefined when nothing provided", () => {
    expect(resolveArtifact({})).toBeUndefined();
  });
});

describe("validateArtifactSize", () => {
  it("passes within the limit", () => {
    expect(() => validateArtifactSize("x".repeat(10), 100)).not.toThrow();
  });
  it("throws over the limit with size info", () => {
    expect(() => validateArtifactSize("x".repeat(101), 100)).toThrowError(/101.*100/);
  });
});
