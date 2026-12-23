import { describe, it, expect } from "vitest";
import { ENTRIES, runChild } from "./helpers/cli-child.js";

// Runs the real CLI entry point with PATH pointing nowhere, so it can never reach (or pay for)
// a real member CLI: every run here ends at the "need 2 working CLIs" preflight.
describe("stdin artifact", () => {
  it("an open stdin pipe with no data does not block the run", async () => {
    const r = await runChild({ entry: ENTRIES.test, args: ["Is 17 prime?", "--members", "claude,codex", "--rounds", "0", "--no-save"], stdin: "open" });
    expect(r.secs).toBeLessThan(15);
    expect(r.stderr).not.toMatch(/requires an artifact/);
  });

  it("piped content still becomes the artifact, even from a slow producer", async () => {
    const r = await runChild({
      entry: ENTRIES.test, args: ["--mode", "review", "--members", "claude,codex", "--no-save"],
      stdin: { feed: (stdin) => { setTimeout(() => { stdin.write("function add(a, b) { return a - b }\n"); stdin.end(); }, 800); } },
    });
    expect(r.stderr).not.toMatch(/requires an artifact/); // it got past the artifact check to preflight
  });
});
