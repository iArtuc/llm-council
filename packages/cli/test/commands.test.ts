import { describe, it, expect } from "vitest";
import { parseSlash } from "../src/interactive/commands.js";

describe("parseSlash", () => {
  it("returns null for non-slash input (a question)", () => {
    expect(parseSlash("what is the best sort?")).toBeNull();
    expect(parseSlash("   leading space then text")).toBeNull();
  });

  it("maps config commands to menu actions", () => {
    expect(parseSlash("/members")).toEqual({ kind: "menu", target: "members" });
    expect(parseSlash("/mode")).toEqual({ kind: "menu", target: "mode" });
    expect(parseSlash("/effort")).toEqual({ kind: "menu", target: "effort" });
    expect(parseSlash("/chairman")).toEqual({ kind: "menu", target: "chairman" });
    expect(parseSlash("/rounds")).toEqual({ kind: "menu", target: "rounds" });
  });

  it("parses /file with a path and trims surrounding whitespace", () => {
    expect(parseSlash("/file ./notes.md")).toEqual({ kind: "file", path: "./notes.md" });
    expect(parseSlash("  /file   /tmp/a.txt  ")).toEqual({ kind: "file", path: "/tmp/a.txt" });
  });

  it("treats /file with no path as unknown", () => {
    expect(parseSlash("/file")).toEqual({ kind: "unknown", input: "/file" });
  });

  it("parses save toggles", () => {
    expect(parseSlash("/save")).toEqual({ kind: "save", enabled: true });
    expect(parseSlash("/no-save")).toEqual({ kind: "save", enabled: false });
  });

  it("parses /log with and without an id", () => {
    expect(parseSlash("/log")).toEqual({ kind: "log" });
    expect(parseSlash("/log run-123")).toEqual({ kind: "log", id: "run-123" });
  });

  it("parses bare commands", () => {
    expect(parseSlash("/clear")).toEqual({ kind: "clear" });
    expect(parseSlash("/doctor")).toEqual({ kind: "doctor" });
    expect(parseSlash("/help")).toEqual({ kind: "help" });
    expect(parseSlash("/exit")).toEqual({ kind: "exit" });
  });

  it("flags unknown slash commands", () => {
    expect(parseSlash("/frobnicate")).toEqual({ kind: "unknown", input: "/frobnicate" });
  });
});
