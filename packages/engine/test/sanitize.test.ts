import { describe, it, expect } from "vitest";
import { makeLineRenderer, stripAnsi } from "../src/adapters/sanitize.js";

function render(chunks: string[]): string {
  const r = makeLineRenderer();
  let out = "";
  for (const c of chunks) out += r.push(c);
  out += r.flush();
  return out;
}

describe("makeLineRenderer", () => {
  it("passes plain text through unchanged", () => {
    expect(render(["hello world"])).toBe("hello world");
    expect(render(["line1\n", "line2\n"])).toBe("line1\nline2\n");
  });

  it("applies ollama-style word-wrap redraw (back-N + erase + reprint)", () => {
    // Real failure: "...detai" then ESC[5D (back 5) ESC[K (erase) then "details."
    const raw = "Provides unnecessary detai\x1b[5D\x1b[Kdetails.";
    expect(render([raw])).toBe("Provides unnecessary details.");
  });

  it("reconstructs valid JSON corrupted by cursor redraws", () => {
    const raw =
      '{"ranking": ["A", "C", "B"], "critiques": {"A": "Provides unnecessary detai\x1b[5D\x1b[Kdetails.", "B": "ok"}}';
    const clean = render([raw]);
    expect(() => JSON.parse(clean)).not.toThrow();
    expect(JSON.parse(clean).ranking).toEqual(["A", "C", "B"]);
  });

  it("handles \\r carriage-return overwrite (progress style)", () => {
    expect(render(["loading...\rdone      "])).toBe("done      ");
  });

  it("handles an escape sequence split across chunks", () => {
    // "detai" + ESC, then "[5D" + ESC[K + "details."
    expect(render(["abc detai\x1b", "[5D\x1b[Kdetails."])).toBe("abc details.");
  });

  it("strips unknown CSI and OSC sequences", () => {
    expect(render(["\x1b[1mbold\x1b[0m text"])).toBe("bold text");
    expect(render(["\x1b]0;title\x07visible"])).toBe("visible");
  });

  it("emits committed lines on push, partial line on flush", () => {
    const r = makeLineRenderer();
    expect(r.push("first\nsec")).toBe("first\n");
    expect(r.flush()).toBe("sec");
  });
});

describe("stripAnsi", () => {
  it("removes CSI and OSC sequences", () => {
    expect(stripAnsi("\x1b[31merror\x1b[0m")).toBe("error");
  });
});
