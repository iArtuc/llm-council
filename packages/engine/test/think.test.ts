import { describe, it, expect } from "vitest";

import { stripThink } from "../src/think.js";
import { parseRanking } from "../src/ranking.js";
import { runCouncil } from "../src/council.js";
import { CouncilMember, MemberError, Transcript } from "../src/types.js";

describe("stripThink", () => {
  it("removes a single <think>…</think> block", () => {
    expect(stripThink("<think>reasoning here</think>The answer.")).toBe("The answer.");
  });

  it("removes a block containing braces and newlines", () => {
    expect(stripThink('<think>{ score: 1 }\nmore</think>\n{"ranking":[]}')).toBe('{"ranking":[]}');
  });

  it("removes multiple blocks", () => {
    expect(stripThink("<think>a</think>X<think>b</think>Y")).toBe("XY");
  });

  it("drops a dangling unclosed <think> to end of string", () => {
    expect(stripThink("partial answer<think>cut off mid-thought")).toBe("partial answer");
  });

  it("is case-insensitive", () => {
    expect(stripThink("<THINK>x</THINK>done")).toBe("done");
  });

  it("leaves text without think tags untouched", () => {
    expect(stripThink("just a plain answer")).toBe("just a plain answer");
  });
});

describe("parseRanking with reasoning output", () => {
  const labelToMember = { A: "claude", B: "codex" };

  it("parses ranking JSON that follows a <think> block containing braces", () => {
    const raw =
      "<think>Let me weigh them. A uses { and } in code, B is clearer.</think>\n" +
      '```json\n{"ranking":["B","A"],"critiques":{}}\n```';
    expect(parseRanking("x", raw, labelToMember).order).toEqual(["codex", "claude"]);
  });
});

describe("council stores reasoning members' answers without think blocks", () => {
  function fixedMember(id: string, reasoning: boolean, text: string): CouncilMember {
    return {
      id,
      name: id,
      reasoning,
      async *ask(_p: string, signal: AbortSignal): AsyncIterable<string> {
        if (signal.aborted) throw new MemberError(id, "cancelled", "aborted");
        yield text;
      },
    };
  }

  it("strips <think> from a reasoning member's stored answer but not a normal member's prose", async () => {
    const members = [
      fixedMember("r", true, "<think>internal chain of thought</think>The clean answer."),
      // a non-reasoning member whose prose legitimately mentions the literal tag
      fixedMember("n", false, "Use a <think> tag in your HTML like so."),
    ];
    let transcript: Transcript | undefined;
    for await (const e of runCouncil({
      question: "q",
      members,
      rounds: 0,
      chairman: { mode: "fixed", id: "n" },
      timeoutMs: 5000,
    })) {
      if (e.type === "done") transcript = e.transcript;
    }
    expect(transcript!.answers["r"]).toBe("The clean answer.");
    expect(transcript!.answers["r"]).not.toMatch(/think/i);
    // a normal member's answer is left exactly as written
    expect(transcript!.answers["n"]).toBe("Use a <think> tag in your HTML like so.");
  });
});
