import { describe, it, expect, vi } from "vitest";

import * as spawnMod from "../src/adapters/spawn.js";
import { antigravityAdapter } from "../src/adapters/antigravity.js";

function captured(make: () => { ask: Function }) {
  const spy = vi.spyOn(spawnMod, "spawnStream").mockReturnValue((async function* () {})());
  make().ask("hello", new AbortController().signal);
  const call = spy.mock.calls[0];
  spy.mockRestore();
  return { cmd: call[1] as string, args: call[2] as string[] };
}

describe("antigravity (agy) adapter", () => {
  it("runs `agy -p <prompt>` and keeps the stable `gemini` member id", () => {
    const m = antigravityAdapter();
    expect(m.id).toBe("gemini");
    const { cmd, args } = captured(() => antigravityAdapter());
    expect(cmd).toBe("agy");
    expect(args).toEqual(["-p", "hello"]);
  });

  it("maps effort to --effort (agy accepts low|medium|high|xhigh|max)", () => {
    const { args } = captured(() => antigravityAdapter(undefined, "xhigh"));
    expect(args).toEqual(["-p", "hello", "--effort", "xhigh"]);
  });

  it("adds --model when a model is provided", () => {
    const { args } = captured(() => antigravityAdapter("gemini-3-pro"));
    expect(args).toEqual(["-p", "hello", "--model", "gemini-3-pro"]);
  });
});
