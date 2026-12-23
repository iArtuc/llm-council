import { describe, it, expect, vi } from "vitest";

// We test arg construction by spying on spawnStream.
import * as spawnMod from "../src/adapters/spawn.js";
import { claudeAdapter } from "../src/adapters/claude.js";
import { codexAdapter } from "../src/adapters/codex.js";

function capturedArgs(makeAdapter: () => { ask: Function }) {
  const spy = vi.spyOn(spawnMod, "spawnStream").mockReturnValue((async function* () {})());
  makeAdapter().ask("hello", new AbortController().signal);
  const args = spy.mock.calls[0][2] as string[];
  spy.mockRestore();
  return args;
}

describe("adapter effort mapping", () => {
  it("claude maps effort to --effort", () => {
    expect(capturedArgs(() => claudeAdapter(undefined, "high"))).toContain("--effort");
    expect(capturedArgs(() => claudeAdapter(undefined, "high"))).toContain("high");
  });
  it("codex maps effort to -c model_reasoning_effort=", () => {
    const args = capturedArgs(() => codexAdapter(undefined, "low"));
    expect(args).toContain("-c");
    expect(args).toContain("model_reasoning_effort=low");
  });
  it("codex runs outside a git repo (exec refuses there without the flag)", () => {
    expect(capturedArgs(() => codexAdapter())).toContain("--skip-git-repo-check");
  });
  it("passes the extended levels through unchanged", () => {
    expect(capturedArgs(() => claudeAdapter(undefined, "max"))).toEqual(expect.arrayContaining(["--effort", "max"]));
    expect(capturedArgs(() => codexAdapter(undefined, "xhigh"))).toContain("model_reasoning_effort=xhigh");
  });
  it("every registry member that runs a subscription CLI supports effort", async () => {
    const { MEMBER_REGISTRY } = await import("../src/registry.js");
    expect(["claude", "codex", "gemini"].every((id) => MEMBER_REGISTRY[id].supportsEffort)).toBe(true);
  });
  // agy's --effort mapping lives in adapters.antigravity.test.ts.
});
