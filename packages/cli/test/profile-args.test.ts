import { describe, it, expect } from "vitest";
import { profileToArgv, argsToProfile, withProfile } from "../src/profile-args.js";
import { parseArgs } from "../src/args.js";
import type { Profile } from "@council/engine";

const base: Profile = {
  name: "p", savedAt: "2026-06-18T00:00:00.000Z",
  mode: "critique", effort: "high", members: ["claude", "codex"],
  rounds: 2, chairman: { mode: "fixed", id: "codex" },
};

describe("profileToArgv", () => {
  it("emits a flag for each specified field", () => {
    expect(profileToArgv(base)).toEqual([
      "--mode", "critique", "--effort", "high",
      "--members", "claude,codex", "--rounds", "2", "--chairman", "codex",
    ]);
  });
  it("emits chairman 'voted' as the literal token", () => {
    const argv = profileToArgv({ name: "p", savedAt: "t", chairman: { mode: "voted" } });
    expect(argv).toEqual(["--chairman", "voted"]);
  });
  it("emits rounds 'auto' literally", () => {
    expect(profileToArgv({ name: "p", savedAt: "t", rounds: "auto" })).toEqual(["--rounds", "auto"]);
  });
  it("omits unspecified fields", () => {
    expect(profileToArgv({ name: "p", savedAt: "t" })).toEqual([]);
  });
});

describe("argsToProfile", () => {
  it("captures the resolved run settings", () => {
    const args = parseArgs(["critique", "--effort", "high", "--members", "claude,codex", "--rounds", "2", "--chairman", "codex"]);
    const p = argsToProfile(args, "p", "2026-06-18T00:00:00.000Z");
    expect(p).toEqual(base);
  });
  it("omits effort when it was never specified (resolved later by mode)", () => {
    const args = parseArgs(["what is 2+2?"]); // no --effort
    const p = argsToProfile(args, "q", "t");
    expect(p.effort).toBeUndefined();
    expect(p.mode).toBeUndefined(); // ask is resolved in main(), not stored on Args
  });
});

describe("profileToArgv → parseArgs round-trip with CLI override", () => {
  it("CLI flags after the profile win", () => {
    const merged = parseArgs([...profileToArgv(base), "--members", "claude,gemini", "follow-up question"]);
    expect(merged.members).toEqual(["claude", "gemini"]); // CLI overrode the profile
    expect(merged.mode).toBe("critique");                  // profile value kept
    expect(merged.question).toBe("follow-up question");
  });
});

describe("quick / deadline in profiles", () => {
  it("argsToProfile stores quick and deadline", () => {
    const p = argsToProfile(parseArgs(["profile", "save", "x", "--quick", "--deadline", "90"]), "x", "t");
    expect(p).toMatchObject({ name: "x", savedAt: "t", quick: true, deadline: 90 });
  });
  it("omits them when not given", () => {
    const p = argsToProfile(parseArgs(["q"]), "x", "t");
    expect("quick" in p).toBe(false);
    expect("deadline" in p).toBe(false);
  });
  it("round-trips through argv", () => {
    const p: Profile = { name: "x", savedAt: "t", quick: true, deadline: 90 };
    expect(profileToArgv(p)).toEqual(["--quick", "--deadline", "90"]);
    const a = parseArgs(profileToArgv(p));
    expect(a.quick).toBe(true);
    expect(a.deadline).toBe(90);
  });
});

describe("withProfile", () => {
  const apply = (raw: string[], p: Partial<Profile>) => withProfile(raw, parseArgs(raw), { name: "p", savedAt: "t", ...p });
  it("a typed positional mode beats the profile mode and keeps --diff", () => {
    const a = apply(["review", "--diff"], { mode: "critique" });
    expect(a.mode).toBe("review");
    expect(a.diff).toBe(true);
  });
  it("a typed flag wins; other profile fields apply", () => {
    const a = apply(["q", "--effort", "high"], { effort: "low", members: ["claude", "codex"] });
    expect(a.effort).toBe("high");
    expect(a.members).toEqual(["claude", "codex"]);
    expect(a.question).toBe("q");
  });
  it("on follow the profile mode is never applied", () => {
    const a = apply(["follow", "q"], { mode: "decide", rounds: 0 });
    expect(a.command).toBe("follow");
    expect(a.mode).toBeUndefined();
    expect(a.rounds).toBe(0);
  });
  it("a profile quick is dropped when --rounds or --chairman voted is typed; its deadline stays", () => {
    for (const raw of [["q", "--rounds", "2"], ["q", "--chairman", "voted"]]) {
      const a = apply(raw, { quick: true, deadline: 60 });
      expect(a.quick).toBeFalsy();
      expect(a.deadline).toBe(60);
      expect(apply(raw, { deadline: 90 }).deadline).toBe(90);
    }
    expect(apply(["q"], { quick: true }).quick).toBe(true);
  });
  it("a --rounds or voted that is another option's value keeps the profile quick", () => {
    expect(apply(["q", "--chairman", "--rounds"], { quick: true }).quick).toBe(true);
  });
  it("applies the profile mode when the user set none", () => {
    expect(apply(["q"], { mode: "decide" }).mode).toBe("decide");
  });
});
