import { describe, it, expect } from "vitest";
import { childEnv } from "./helpers/cli-child.js";

// Lives in a .subprocess file because only those may import the child helper (launch-guard.test.ts).
describe("child env sentinel", () => {
  it("defaults a child's OLLAMA_HOST to a closed port and keeps a given one", () => {
    expect(childEnv({}).OLLAMA_HOST).toBe("http://127.0.0.1:9");
    expect(childEnv({ env: { OLLAMA_HOST: "http://127.0.0.1:5" } }).OLLAMA_HOST).toBe("http://127.0.0.1:5");
  });
});
