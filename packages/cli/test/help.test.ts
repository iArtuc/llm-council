import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { parseArgs } from "../src/args.js";
import { HELP, wantsHelp } from "../src/help.js";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

describe("help", () => {
  let h: MainHarness;
  beforeEach(() => { h = createHarness(); });
  afterEach(() => h.cleanup());
  it.each([["--help"], ["-h"], ["help"], ["review", "--help"], ["doctor", "-h"], ["workspace", "--help"]])("%s %s prints help and exits 0", async (...argv) => {
    const r = await h.run(argv.filter((x): x is string => typeof x === "string"));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pnpm council decide");
  });
  it("a question about help is still a question", () => {
    for (const q of [["help me choose a database"], ["help", "me"], ["what does -h do"], ["profile", "load", "x", "--", "--help"]]) expect(wantsHelp(q), q.join(" ")).toBe(false);
  });
  it("every option it lists is one the parser knows", () => {
    for (const argv of [["q", "--members", "claude,codex,gemini,local-qwen", "--effort", "xhigh", "--rounds", "auto", "--no-save", "--json"], ["q", "--quick"], ["review", "--diff", "--preview"], ["critique", "--file", "plan.md"], ["review", "--recheck", "abc", "--finding", "all"], ["follow", "what about cost?"], ["log", "abc"], ["eval", "--dry-run"]]) {
      expect(() => parseArgs(argv), argv.join(" ")).not.toThrow();
      for (const f of argv.filter((x) => x.startsWith("--"))) expect(HELP).toContain(f);
    }
  });
});
