import { describe, it, expect, vi } from "vitest";
import type { Profile } from "@council/engine";
import { parseArgs, validateChairReserve } from "../src/args.js";
import { withProfile } from "../src/profile-args.js";

describe("parseArgs", () => {
  it("defaults to a run in ask mode", () => {
    const a = parseArgs(["what is 2+2?"]);
    expect(a.command).toBe("run");
    expect(a.mode).toBeUndefined(); // resolved to "ask" by main()
    expect(a.question).toBe("what is 2+2?");
    expect(a.noSave).toBe(false);
  });
  it("parses mode as first positional", () => {
    const a = parseArgs(["critique", "--file", "x.md"]);
    expect(a.command).toBe("run");
    expect(a.mode).toBe("critique");
    expect(a.files).toEqual(["x.md"]);
  });
  it("accepts the extended effort levels xhigh and max", () => {
    expect(parseArgs(["hi", "--effort", "xhigh"]).effort).toBe("xhigh");
    expect(parseArgs(["hi", "--effort", "max"]).effort).toBe("max");
  });
  it("parses --no-save", () => {
    expect(parseArgs(["hi", "--no-save"]).noSave).toBe(true);
  });
  it("parses the log command", () => {
    expect(parseArgs(["log"]).command).toBe("log");
    const withId = parseArgs(["log", "rid-123"]);
    expect(withId.command).toBe("log");
    expect(withId.runRef).toBe("rid-123");
  });
  it("parses follow with latest (no --run) and a question", () => {
    const a = parseArgs(["follow", "what about cost?"]);
    expect(a.command).toBe("follow");
    expect(a.question).toBe("what about cost?");
    expect(a.runRef).toBeUndefined();
  });
  it("parses follow with an explicit --run and --mode", () => {
    const a = parseArgs(["follow", "rethink it", "--run", "rid-7", "--mode", "decide"]);
    expect(a.runRef).toBe("rid-7");
    expect(a.mode).toBe("decide");
  });
  it("parses 'profile list'", () => {
    const a = parseArgs(["profile", "list"]);
    expect(a.command).toBe("profile");
    expect(a.profileAction).toBe("list");
  });
  it("parses 'profile show <name>'", () => {
    const a = parseArgs(["profile", "show", "quick-ask"]);
    expect(a.command).toBe("profile");
    expect(a.profileAction).toBe("show");
    expect(a.profileName).toBe("quick-ask");
  });
  it("parses 'profile delete <name>'", () => {
    const a = parseArgs(["profile", "delete", "quick-ask"]);
    expect(a.profileAction).toBe("delete");
    expect(a.profileName).toBe("quick-ask");
  });
  it("parses 'profile save <name>' with run flags carried on Args", () => {
    const a = parseArgs(["profile", "save", "rev", "--mode", "review", "--members", "claude,codex"]);
    expect(a.command).toBe("profile");
    expect(a.profileAction).toBe("save");
    expect(a.profileName).toBe("rev");
    expect(a.mode).toBe("review");
    expect(a.members).toEqual(["claude", "codex"]);
  });
  it("parses 'profile load <name> -- question' capturing the rest verbatim", () => {
    const a = parseArgs(["profile", "load", "rev", "--", "why is the sky blue?", "--members", "claude,gemini"]);
    expect(a.command).toBe("profile");
    expect(a.profileAction).toBe("load");
    expect(a.profileName).toBe("rev");
    expect(a.profileRest).toEqual(["why is the sky blue?", "--members", "claude,gemini"]);
  });
  it("parses 'profile load <name>' without the -- separator", () => {
    const a = parseArgs(["profile", "load", "rev", "a question"]);
    expect(a.profileRest).toEqual(["a question"]);
  });
});

describe("parseArgs eval", () => {
  it("parses the eval command and its flags", () => {
    const a = parseArgs(["eval", "--questions", "q.json", "--judge", "codex", "--dry-run", "--yes", "--members", "claude,codex"]);
    expect(a.command).toBe("eval");
    expect(a.questionsFile).toBe("q.json");
    expect(a.judge).toBe("codex");
    expect(a.dryRun).toBe(true);
    expect(a.yes).toBe(true);
    expect(a.members).toEqual(["claude", "codex"]);
  });
  it("defaults: no dry run, no --yes", () => {
    const a = parseArgs(["eval"]);
    expect(a.dryRun).toBe(false);
    expect(a.yes).toBe(false);
    expect(a.questionsFile).toBeUndefined();
  });
});

describe("parseArgs mcp", () => {
  it("parses the mcp command", () => {
    expect(parseArgs(["mcp"]).command).toBe("mcp");
    expect(parseArgs(["mcp"]).mcpWorktree).toBeUndefined();
  });
  it("parses --worktree and rejects every other shape of it", () => {
    const a = parseArgs(["mcp", "--worktree", "x"]);
    expect([a.command, a.mcpWorktree]).toEqual(["mcp", "x"]);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["mcp", "--worktree"], ["mcp", "--worktree", ""], ["mcp", "--worktree", "a", "--worktree", "b"], ["mcp", "--worktree", "a", "--foo"], ["mcp", "--foo", "--worktree", "a"], ["mcp", "--worktre", "a"], ["mcp", "--foo"], ["mcp", "x"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
      expect(err).toHaveBeenCalledWith("Usage: council mcp [--worktree <dir>]");
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("parseArgs unknown flags", () => {
  it("rejects a mistyped flag with exit 2 instead of taking it as question text", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["review", "--diff", "--quick", "--deadlin", "120"], ["q", "--jsn"], ["log", "--serch", "x"], ["follow", "q", "--memebrs", "codex"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
      expect(err).toHaveBeenCalledWith("Unknown flag: --deadlin");
    } finally { exit.mockRestore(); err.mockRestore(); }
    expect(parseArgs(["what is -x?"]).question).toBe("what is -x?");
  });
});

describe("parseArgs eval-only flags", () => {
  it("rejects --dry-run/--yes/--judge/--questions outside eval (a run would silently spend)", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["q", "--dry-run"], ["q", "--yes"], ["q", "--judge", "codex"], ["decide", "q", "--questions", "x.json"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("parseArgs diff flags", () => {
  it("parses --diff, candidate, selectors, paths and preview", () => {
    const d = parseArgs(["review", "--diff"]);
    expect(d).toMatchObject({ diff: true, paths: [], preview: false });
    expect(d.diffRefCandidate).toBeUndefined();
    const c = parseArgs(["review", "--diff", "main"]);
    expect(c.diffRefCandidate).toEqual({ token: "main", index: 0 });
    expect(c.question).toBeUndefined();
    const p = parseArgs(["review", "--diff", "--preview"]);
    expect(p.diffRefCandidate).toBeUndefined();
    expect(p.preview).toBe(true);
    expect(parseArgs(["review", "--staged"]).diffSelector).toBe("staged");
    expect(parseArgs(["review", "--base", "dev"])).toMatchObject({ diffSelector: "base", base: "dev", diff: true });
    expect(parseArgs(["review", "--diff", "--path", "a.txt", "--path", "b[1].txt"]).paths).toEqual(["a.txt", "b[1].txt"]);
  });
  it("parses repeatable --file", () => {
    expect(parseArgs(["review", "--file", "a.ts", "--file", "b spec.md", "--file", "a.ts"]).files).toEqual(["a.ts", "b spec.md", "a.ts"]);
    expect(parseArgs(["q"]).files).toEqual([]);
    expect(parseArgs(["review", "--file", "a", "--preview"]).preview).toBe(true);
    expect(parseArgs(["review", "--file", "./-x.md"]).files).toEqual(["./-x.md"]);
  });
  it("parses repeatable --context-file beside a diff selector", () => {
    const a = parseArgs(["review", "--diff", "--context-file", "a.md", "--context-file", "b.md"]);
    expect(a.contextFiles).toEqual(["a.md", "b.md"]);
    expect(a.diff).toBe(true);
    const b = parseArgs(["review", "--staged", "--path", "x.ts", "--context-file", "a.md", "--preview"]);
    expect(b).toMatchObject({ paths: ["x.ts"], preview: true, contextFiles: ["a.md"] });
    expect(parseArgs(["q"]).contextFiles).toEqual([]);
  });
  it("profile load forwards --context-file to the run parser", () => {
    expect(parseArgs(["profile", "load", "my-review", "--diff", "--context-file", "spec.md", "--preview"])).toMatchObject({ command: "profile", profileAction: "load", profileRest: ["--diff", "--context-file", "spec.md", "--preview"] });
  });
  it("rejects misplaced --context-file with exit 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["review", "--diff", "--context-file"], ["review", "--diff", "--context-file", "-x"], ["review", "--context-file", "a.md"], ["review", "--diff", "--file", "f.md", "--context-file", "a.md"], ["review", "--file", "f.md", "--context-file", "a.md"], ["follow", "q", "--context-file", "a.md"], ["review", "--recheck", "id1", "--finding", "1", "--context-file", "a.md"], ["eval", "--context-file", "a.md"], ["mcp", "--context-file", "a.md"], ["profile", "save", "p", "--context-file", "a.md"], ["profile", "list", "--context-file", "a.md"], ["profile", "show", "p", "--context-file", "a.md"], ["profile", "delete", "p", "--context-file", "a.md"], ["profile", "default", "p", "--context-file", "a.md"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
  it("does not mistake a --members value of another option for a typed --members", () => {
    expect(parseArgs(["follow", "q", "--chairman", "--members"]).membersGiven).toBeFalsy();
  });
  it("rejects conflicting or misplaced diff flags with exit 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["review", "--staged", "--base", "main"], ["review", "--diff", "--file", "x"], ["review", "--file"], ["review", "--file", ""], ["review", "--file", "--preview"], ["review", "--file", "x", "--diff"], ["review", "--file", "x", "--staged"], ["review", "--file", "x", "--base", "main"], ["review", "--file", "x", "--path", "p"], ["follow", "q", "--file", "x"], ["review", "--path", "a"], ["review", "--preview"], ["follow", "--diff", "q"], ["log", "--diff"], ["review", "--diff", "--path", "--preview"], ["review", "--base", "--preview"], ["review", "--file", "a.md", "--preview", "--json"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("--format", () => {
  it("parses pr, defaults to text, and keeps log's run ref", () => {
    expect(parseArgs(["review", "--diff", "--format", "pr"]).format).toBe("pr");
    expect(parseArgs(["review", "--diff"]).format).toBe("text");
    const l = parseArgs(["log", "abc", "--format", "pr"]);
    expect([l.format, l.runRef]).toEqual(["pr", "abc"]);
  });
  it("rejects bad values and --json / profile save combinations with exit 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["--format", "xml"], ["review", "--diff", "--format", "pr", "--json"], ["profile", "save", "p", "--format", "pr"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("parseArgs --quick / --deadline", () => {
  it("parses --quick and --deadline", () => {
    const a = parseArgs(["q", "--quick"]);
    expect(a.quick).toBe(true);
    expect(a.deadline).toBeUndefined();
    expect(parseArgs(["q"]).quick).toBe(false);
    expect(parseArgs(["q", "--deadline", "90"]).deadline).toBe(90);
    expect(parseArgs(["q", "--deadline", "10"]).deadline).toBe(10);
    expect(parseArgs(["q", "--deadline", "3600"]).deadline).toBe(3600);
  });
  it("rejects a bad --deadline and eval --quick with exit 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["q", "--deadline", "5"], ["q", "--deadline", "9"], ["q", "--deadline", "3601"], ["q", "--deadline", "10.5"], ["q", "--deadline", "abc"], ["q", "--deadline", "12.5"], ["q", "--deadline"], ["eval", "--quick", "--dry-run"], ["eval", "--deadline", "30", "--dry-run"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
      expect(err.mock.calls.flat().some((m) => String(m).includes("--deadline must be an integer 10..3600 (seconds)"))).toBe(true);
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("parseArgs log flag values", () => {
  it("a log flag whose value is another option exits 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [["log", "--search", "--limit"], ["log", "--search", "--json"], ["log", "--member", "--limit"], ["log", "--since", "--search"], ["log", "--limit", "--search"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("--chair-reserve parsing", () => {
  it("accepts 5..D-5 with --quick and rejects the rest with exit 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [
        ["q", "--quick", "--chair-reserve", "3"],
        ["q", "--chair-reserve", "10"],
        ["q", "--quick", "--deadline", "10", "--chair-reserve", "6"],
        ["q", "--quick", "--chair-reserve", "116"],
      ]) expect(() => validateChairReserve(parseArgs(argv)), argv.join(" ")).toThrow("exit 2");
      expect(validateChairReserve(parseArgs(["q", "--quick", "--deadline", "10", "--chair-reserve", "5"])).chairReserve).toBe(5);
      expect(validateChairReserve(parseArgs(["q", "--quick", "--chair-reserve", "115"])).chairReserve).toBe(115);
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("--chair-reserve with a profile", () => {
  it("checks the merged options, so a quick profile allows --chair-reserve", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const argv = ["q", "--profile", "fast", "--chair-reserve", "30"];
      const quick: Profile = { name: "fast", savedAt: "t", quick: true };
      expect(validateChairReserve(withProfile(argv, parseArgs(argv), quick)).chairReserve).toBe(30);
      const slow: Profile = { name: "slow", savedAt: "t" };
      expect(() => validateChairReserve(withProfile(argv, parseArgs(argv), slow))).toThrow("exit 2");
      const short: Profile = { name: "short", savedAt: "t", quick: true, deadline: 20 };
      expect(() => validateChairReserve(withProfile(argv, parseArgs(argv), short))).toThrow("exit 2");
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("eval --suite review", () => {
  const trap = () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const msgs: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation((m: unknown) => { msgs.push(String(m)); });
    return { msgs, restore: () => { exit.mockRestore(); err.mockRestore(); } };
  };
  it("parses the suite", () => {
    expect(parseArgs(["eval", "--suite", "review"]).suite).toBe("review");
    expect(parseArgs(["eval"]).suite).toBeUndefined();
  });
  it("rejects an unknown suite and --suite outside eval", () => {
    const t = trap();
    try {
      for (const argv of [["eval", "--suite", "bogus"], ["eval", "--suite"], ["q", "--suite", "review"]]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
    } finally { t.restore(); }
  });
  it("rejects the flags the arms do not honour, naming the flag", () => {
    const t = trap();
    try {
      for (const extra of [["--questions", "x"], ["--judge", "claude"], ["--rounds", "0"], ["--chairman", "codex"], ["--mode", "review"], ["--quick"]]) {
        t.msgs.length = 0;
        expect(() => parseArgs(["eval", "--suite", "review", ...extra]), extra.join(" ")).toThrow("exit 2");
        expect(t.msgs.join("\n")).toContain(extra[0]);
      }
    } finally { t.restore(); }
  });
  it("checks --chair-reserve against the review deadline without --quick", () => {
    const t = trap();
    try {
      expect(validateChairReserve(parseArgs(["eval", "--suite", "review", "--deadline", "60", "--chair-reserve", "55"])).chairReserve).toBe(55);
      expect(() => validateChairReserve(parseArgs(["eval", "--suite", "review", "--deadline", "60", "--chair-reserve", "56"]))).toThrow("exit 2");
    } finally { t.restore(); }
  });
  it("keeps plain eval rejecting --deadline", () => {
    const t = trap();
    try {
      expect(() => parseArgs(["eval", "--deadline", "60", "--dry-run"])).toThrow("exit 2");
      expect(t.msgs.join("\n")).toContain("not supported by eval yet");
    } finally { t.restore(); }
  });
});

describe("recheck args", () => {
  const base = ["review", "--recheck", "R1", "--finding", "1"];
  const exits = (argv: string[]) => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try { expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2"); } finally { exit.mockRestore(); err.mockRestore(); }
  };
  it("parses the run id and the finding spec", () => {
    const a = parseArgs(["review", "--recheck", "R1", "--finding", "1,3"]);
    expect(a.recheck).toBe("R1");
    expect(a.findingSpec).toBe("1,3");
  });
  it("accepts --preview, --no-save, --no-profile and one --members id", () => {
    expect(parseArgs(["review", "--recheck", "R1", "--finding", "all", "--preview"]).preview).toBe(true);
    expect(parseArgs([...base, "--no-save", "--no-profile"]).noSave).toBe(true);
    const a = parseArgs([...base, "--members", "codex"]);
    expect(a.members).toEqual(["codex"]);
    expect(a.membersGiven).toBe(true);
  });
  it("rejects a missing or misplaced --recheck/--finding, a bad spec and --json with --preview", () => {
    exits(["review", "--recheck", "R1", "--finding", "1", "--json", "--preview"]);
    exits(["review", "--recheck", "R1"]);
    exits(["review", "--finding", "1"]);
    exits(["ask", "--recheck", "R1", "--finding", "1"]);
    for (const spec of ["0", "1,,3", "x", "-1"]) exits(["review", "--recheck", "R1", "--finding", spec]);
  });
  it("rejects flags that do not apply", () => {
    for (const extra of [
      ["--profile", "p"], ["--rounds", "0"], ["--chairman", "claude"], ["--quick"], ["--deadline", "60"], ["--chair-reserve", "10"],
      ["--effort", "high"], ["--file", "a.ts"], ["--diff"], ["--staged"], ["--base", "main"], ["--path", "a.ts"],
      ["--format", "pr"], ["--run", "R0"], ["why"], ["--members", "claude,codex"],
    ]) exits([...base, ...extra]);
  });
});

describe("review eval selection flags", () => {
  const R = ["eval", "--suite", "review"];
  const exits = (argv: string[]) => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try { expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2"); } finally { exit.mockRestore(); err.mockRestore(); }
  };
  it("parses and canonicalises", () => {
    const a = parseArgs([...R, "--fixture", "r05, r09", "--arms", "solo,quick", "--chair", "codex", "--solo", "codex"]);
    expect(a.fixtures).toEqual(["r05", "r09"]);
    expect(a.arms).toEqual(["quick", "solo"]);
    expect(a.chair).toBe("codex");
    expect(a.solo).toBe("codex");
    expect(parseArgs([...R, "--arms", "full", "--chair", "codex"]).chair).toBe("codex");
    expect(parseArgs([...R, "--arms", "quick", "--deadline", "60"]).deadline).toBe(60);
  });
  it("rejects bad lists", () => {
    for (const x of [["--arms", "quick,quick"], ["--arms", "quick,bogus"], ["--arms", ""], ["--fixture", "r05,,r09"], ["--fixture", "r05,r05"], ["--fixture"]]) exits([...R, ...x]);
  });
  it("rejects flags for unselected arms", () => {
    for (const x of [["--arms", "solo", "--chair", "codex"], ["--arms", "quick", "--solo", "codex"], ["--arms", "full,solo", "--deadline", "60"], ["--arms", "solo", "--chair-reserve", "20"]]) exits([...R, ...x]);
  });
  it("rejects outside the review suite and the old chairman flag", () => {
    exits(["run", "--fixture", "r01", "q"]);
    exits(["eval", "--arms", "quick"]);
    exits([...R, "--chairman", "codex"]);
  });
  it("rejects an option token as a list or member value", () => {
    for (const f of ["--fixture", "--arms", "--chair", "--solo"]) exits([...R, f, "--dry-run", "--fixture", "r05", "--yes"]);
  });
  it("parses the wall caps and --strict, and rejects bad or misplaced ones", () => {
    const a = parseArgs([...R, "--solo-wall-cap", "60", "--full-wall-cap", "900", "--strict"]);
    expect([a.soloWallCap, a.fullWallCap, a.strict]).toEqual([60, 900, true]);
    expect(parseArgs([...R, "--solo-wall-cap", "60", "--full-wall-cap", "900"]).strict).toBe(false);
    for (const x of [
      ["--solo-wall-cap", "9"], ["--solo-wall-cap", "3601"], ["--solo-wall-cap", "1.5"], ["--solo-wall-cap", "abc"], ["--full-wall-cap"],
      ["--arms", "quick,full", "--solo-wall-cap", "60"], ["--arms", "solo", "--full-wall-cap", "60"],
    ]) exits([...R, ...x]);
    exits(["run", "--strict", "q"]);
    exits(["eval", "--strict"]);
    exits(["mcp", "--strict"]);
    exits(["run", "--solo-wall-cap", "60", "q"]);
  });
  it("rejects review-eval flags on early-return commands", () => {
    for (const f of [["--arms", "solo"], ["--fixture", "r01"], ["--chair", "codex"], ["--solo", "codex"]]) {
      exits(["mcp", ...f]);
      exits(["profile", "show", "p", ...f]);
      exits(["profile", "default", "p", ...f]);
      exits(["profile", "list", ...f]);
    }
  });
});

describe("fingerprinted review flags", () => {
  const H = "sha256:" + "a".repeat(64);
  it("allows --preview --json for a diff selector", () => {
    expect(parseArgs(["review", "--diff", "--preview", "--json"])).toMatchObject({ preview: true, json: true });
    expect(parseArgs(["review", "--staged", "--preview", "--json", "--include-preview-text"])).toMatchObject({ includePreviewText: true });
  });
  it("accepts --require-fingerprint with --json or --format pr", () => {
    expect(parseArgs(["review", "--diff", "--require-fingerprint", H, "--format", "pr"])).toMatchObject({ requireFingerprint: H, format: "pr" });
    expect(parseArgs(["review", "--diff", "--require-fingerprint", H, "--json"])).toMatchObject({ requireFingerprint: H, json: true });
  });
  it("rejects the misplaced and malformed forms with exit 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const cases: Array<[string[], string]> = [
        [["review", "--file", "a.md", "--preview", "--json"], "--json cannot be combined with --preview"],
        [["review", "--diff", "--preview", "--require-fingerprint", H], "--preview cannot be combined"],
        [["review", "--diff", "--require-fingerprint", "abc"], "--require-fingerprint needs sha256:"],
        [["review", "--diff", "--require-fingerprint", "sha256:" + "A".repeat(64)], "--require-fingerprint needs sha256:"],
        [["review", "--diff", "--preview", "--include-preview-text"], "--include-preview-text needs --preview --json"],
        [["review", "--include-preview-text"], "--include-preview-text needs --preview --json"],
        [["review", "--file", "a.md", "--require-fingerprint", H], "--require-fingerprint needs --diff"],
        [["follow", "q", "--require-fingerprint", H], "follow"],
        [["review", "--recheck", "r1", "--finding", "1", "--require-fingerprint", H], "--require-fingerprint is not supported with --recheck"],
      ];
      for (const [argv, msg] of cases) {
        err.mockClear();
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
        expect(String(err.mock.calls[0]?.[0]), argv.join(" ")).toContain(msg);
      }
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("include-untracked args", () => {
  it("parses --include-untracked with --diff and --path", () => {
    expect(parseArgs(["review", "--diff", "--include-untracked", "--path", "src/new.ts"])).toMatchObject({ includeUntracked: true, paths: ["src/new.ts"] });
    expect(parseArgs(["review", "--diff", "--include-untracked", "--path", "./-name"])).toMatchObject({ includeUntracked: true, paths: ["./-name"] });
    expect(parseArgs(["review", "--diff", "--path", "a"]).includeUntracked).toBe(false);
  });
  it("refuses misplaced --include-untracked with exit 2", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const argv of [
        ["review", "--diff", "--include-untracked"],
        ["review", "--staged", "--include-untracked", "--path", "a"],
        ["review", "--base", "main", "--include-untracked", "--path", "a"],
        ["review", "--include-untracked", "--path", "a"],
        ["follow", "--include-untracked"],
        ["review", "--recheck", "id1", "--finding", "1", "--include-untracked"],
        ["mcp", "--include-untracked"],
        ["profile", "save", "x", "--include-untracked"],
        ["review", "--diff", "--include-untracked", "--file", "a", "--path", "b"],
        ["review", "--diff", "--include-untracked", "--path", "../x"],
        ["review", "--diff", "--include-untracked", "--path", "a", "--path", "./a"],
      ]) {
        expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2");
      }
      expect(err.mock.calls.map((c) => String(c[0])).some((m) => m.includes("needs --path"))).toBe(true);
    } finally { exit.mockRestore(); err.mockRestore(); }
  });
});

describe("follow evidence args", () => {
  const exits = (argv: string[]) => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try { expect(() => parseArgs(argv), argv.join(" ")).toThrow("exit 2"); } finally { exit.mockRestore(); err.mockRestore(); }
  };
  it("collects --file and --context-file in argument order, question optional", () => {
    const a = parseArgs(["follow", "--run", "id1", "--file", "a.txt", "--context-file", "b.txt", "--file", "c.txt"]);
    expect(a.evidence).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(a.files).toEqual([]);
    expect(a.contextFiles).toEqual([]);
    expect(a.question).toBeUndefined();
    expect(parseArgs(["follow", "--run", "id1", "--file", "a.txt", "is it fast enough?"]).question).toBe("is it fast enough?");
  });
  it("allows 32 reports and refuses 33", () => {
    const many = (n: number) => ["follow", "--run", "id1", ...Array.from({ length: n }, (_, i) => ["--file", `f${i}.txt`]).flat()];
    expect(parseArgs(many(32)).evidence).toHaveLength(32);
    exits(many(33));
  });
  it("needs --run, a decide mode and no PR format", () => {
    exits(["follow", "--file", "a.txt"]);
    exits(["follow", "--run", "id1", "--file", "a.txt", "--mode", "ask"]);
    expect(parseArgs(["follow", "--run", "id1", "--file", "a.txt", "--mode", "decide"]).mode).toBe("decide");
    exits(["follow", "--run", "id1", "--file", "a.txt", "--format", "pr"]);
  });
  it("keeps plain follow's refusals", () => {
    exits(["follow", "q", "--file", "x"]);
    exits(["follow", "q", "--context-file", "a.md"]);
    exits(["follow", "--include-untracked"]);
    exits(["follow", "--run", "id1", "--file", "a.txt", "--include-untracked"]);
    exits(["follow", "--run", "id1", "--file", "a.txt", "--diff"]);
  });
});
