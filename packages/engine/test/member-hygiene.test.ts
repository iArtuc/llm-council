import { describe, it, expect, vi, afterEach } from "vitest";
import * as spawnMod from "../src/adapters/spawn.js";
import { buildRoster } from "../src/adapters/index.js";

function argsFor(id: string): string[] {
  const spy = vi.spyOn(spawnMod, "spawnStream").mockReturnValue((async function* () {})());
  buildRoster([id])[0].ask("hello", new AbortController().signal);
  const args = spy.mock.calls[0][2] as string[];
  spy.mockRestore();
  return args;
}

describe("member CLI hygiene", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("by default claude and codex calls are not saved as resumable sessions", () => {
    vi.stubEnv("COUNCIL_KEEP_SESSIONS", "");
    vi.stubEnv("COUNCIL_NEUTRAL", "");
    expect(argsFor("claude")).toContain("--no-session-persistence");
    expect(argsFor("codex")).toContain("--ephemeral");
    // Neutral is the default: personal setup does not load.
    expect(argsFor("claude")).toContain("--safe-mode");
    expect(argsFor("codex")).toContain("--ignore-user-config");
  });

  it("COUNCIL_NEUTRAL=0 loads the personal setup again", () => {
    vi.stubEnv("COUNCIL_NEUTRAL", "0");
    expect(argsFor("claude")).not.toContain("--safe-mode");
    expect(argsFor("claude")).not.toContain("--strict-mcp-config");
    expect(argsFor("codex")).not.toContain("--ignore-user-config");
  });

  it("COUNCIL_KEEP_SESSIONS=1 turns session persistence back on", () => {
    vi.stubEnv("COUNCIL_KEEP_SESSIONS", "1");
    expect(argsFor("claude")).not.toContain("--no-session-persistence");
    expect(argsFor("codex")).not.toContain("--ephemeral");
  });

  it("neutral mode strips personal plugins/hooks/CLAUDE.md/MCP and codex user config", () => {
    vi.stubEnv("COUNCIL_NEUTRAL", "1");
    expect(argsFor("claude")).toEqual(expect.arrayContaining(["--safe-mode", "--strict-mcp-config"]));
    expect(argsFor("codex")).toContain("--ignore-user-config");
    // Built-in tools stay: structured output may rely on an internal tool.
    expect(argsFor("claude")).not.toContain("--tools");
  });

  it("codex flags stay before the prompt positional", () => {
    vi.stubEnv("COUNCIL_NEUTRAL", "1");
    const a = argsFor("codex");
    expect(a.indexOf("-")).toBeGreaterThan(a.indexOf("--ephemeral"));
    expect(a.indexOf("-")).toBeGreaterThan(a.indexOf("--ignore-user-config"));
  });
});
