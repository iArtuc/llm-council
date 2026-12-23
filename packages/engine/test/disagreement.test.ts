import { describe, it, expect } from "vitest";
import { disagreementScore } from "../src/disagreement.js";
import { Ballot } from "../src/types.js";

const ballot = (reviewer: string, first: string): Ballot => ({
  reviewer,
  order: [first],
  critiques: {},
});

describe("disagreementScore", () => {
  it("is low with 0 or 1 active voters", () => {
    expect(disagreementScore([])).toBe("low");
    expect(disagreementScore([ballot("a", "x")])).toBe("low");
  });

  it("with 2 voters: high iff first picks differ", () => {
    expect(disagreementScore([ballot("a", "x"), ballot("b", "x")])).toBe("low");
    expect(disagreementScore([ballot("a", "x"), ballot("b", "y")])).toBe("high");
  });

  it("with >=3 voters: high iff no strict-majority first pick", () => {
    expect(disagreementScore([ballot("a", "x"), ballot("b", "x"), ballot("c", "y")])).toBe("low");
    expect(disagreementScore([ballot("a", "x"), ballot("b", "y"), ballot("c", "z")])).toBe("high");
  });
});
