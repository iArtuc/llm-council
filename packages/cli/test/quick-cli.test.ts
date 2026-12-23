import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, Effort, MemberError, mockMember } from "@council/engine";
import { parseArgs } from "../src/args.js";
import { runCommand, RunDeps } from "../src/run.js";
import { createHarness, stubStdin } from "./helpers/main-harness.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "council-quickcli-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe("council --quick entry point", () => {
  const h = createHarness();
  afterAll(() => h.cleanup());
  const run = async (args: string[]) => { const r = await h.run(args); return { ...r, status: r.code }; };
  it("rejects a bad --deadline before probing members", async () => {
    const r = await run(["q", "--quick", "--deadline", "5"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--deadline must be an integer 10..3600");
    expect(r.stderr).not.toContain("Council failed: no working member CLIs");
  });
  it("eval --quick is unsupported", async () => {
    const r = await run(["eval", "--quick", "--dry-run"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--quick is not supported by eval yet");
  });
  it("profile save/show/load carry quick and deadline", async () => {
    expect((await run(["profile", "save", "x", "--quick", "--deadline", "90"])).status).toBe(0);
    const show = await run(["profile", "show", "x"]);
    const p = JSON.parse(show.stdout);
    expect(p.quick).toBe(true);
    expect(p.deadline).toBe(90);
    const load = await run(["profile", "load", "x", "q"]);
    expect(load.status).toBe(1);
    expect(load.stderr).toContain("Council failed: no working member CLIs");
  });
});

describe("runCommand --quick", () => {
  let savedPath: string | undefined, savedHome: string | undefined, restoreStdin: () => void;
  beforeEach(() => {
    restoreStdin = stubStdin();
    savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
    process.env.PATH = home; process.env.COUNCIL_HOME = home;
  });
  afterEach(() => {
    restoreStdin();
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  });

  function harness(opts: { failAnswer?: boolean; failChair?: boolean; roster?: (ids: string[]) => CouncilMember[] } = {}) {
    let o = "", e = "";
    const prompts: string[] = [];
    const efforts: Effort[] = [];
    const deps: RunDeps = {
      roster: (ids, effort) => {
        efforts.push(effort);
        return opts.roster ? opts.roster(ids) : ids.map((id) => mockMember({
          id,
          respond: (prompt) => {
            prompts.push(prompt);
            if (prompt.includes("council chairman")) {
              if (opts.failChair) throw new MemberError(id, "exit", "chair boom");
              return `VERDICT by ${id}`;
            }
            if (opts.failAnswer) throw new MemberError(id, "exit", "boom");
            if (prompt.includes('"ranking"')) return "{}";
            return `answer from ${id}`;
          },
        }));
      },
      doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
      cwd: home, policyHome: home,
      out: (s) => { o += s + "\n"; },
      err: (s) => { e += s + "\n"; },
    };
    return { deps, out: () => o, err: () => e, prompts, efforts };
  }

  it("--quick --chairman voted --json: exit 0, chair note, one JSON object, no rank usage", async () => {
    const h = harness();
    const code = await runCommand(parseArgs(["q", "--quick", "--chairman", "voted", "--members", "codex,gemini", "--json", "--no-save"]), h.deps);
    expect(code).toBe(0);
    expect(h.err()).toContain("quick: no ranking, chair = codex");
    const t = JSON.parse(h.out());
    expect(t.quick).toBe(true);
    expect(t.verdict).not.toBeNull();
    expect(t.usage.some((u: any) => u.stage === "rank")).toBe(false);
  });

  it("says when --rounds cannot run: two members neither rank nor debate", async () => {
    const h = harness();
    expect(await runCommand(parseArgs(["q", "--rounds", "1", "--members", "claude,codex", "--no-save"]), h.deps)).toBe(0);
    expect(h.err()).toContain("--rounds 1 has no effect with 2 members: ranking and debate need at least 3");
    expect(h.prompts.some((p) => p.includes('"rebuttal"'))).toBe(false);
    const three = harness();
    await runCommand(parseArgs(["q", "--rounds", "1", "--members", "claude,codex,gemini", "--no-save"]), three.deps);
    expect(three.err()).not.toContain("has no effect");
  });

  it("ignores --rounds with a note and sends no rank/debate prompt", async () => {
    const h = harness();
    const code = await runCommand(parseArgs(["q", "--quick", "--rounds", "1", "--members", "claude,codex,gemini", "--no-save"]), h.deps);
    expect(code).toBe(0);
    expect(h.err()).toContain("quick: --rounds ignored");
    expect(h.prompts.some((p) => p.includes('"ranking"') || p.includes('"rebuttal"'))).toBe(false);
  });

  it("defaults effort to low, --effort wins", async () => {
    const a = harness();
    await runCommand(parseArgs(["q", "--quick", "--members", "claude,codex,gemini", "--no-save"]), a.deps);
    expect(a.efforts).toEqual(["low"]);
    const b = harness();
    await runCommand(parseArgs(["q", "--quick", "--effort", "high", "--members", "claude,codex,gemini", "--no-save"]), b.deps);
    expect(b.efforts).toEqual(["high"]);
  });

  it("exits 1 with Council failed when every member fails", async () => {
    const h = harness({ failAnswer: true });
    expect(await runCommand(parseArgs(["q", "--quick", "--members", "claude,codex", "--no-save"]), h.deps)).toBe(1);
    expect(h.err()).toContain("Council failed");
  });

  it("exits 3 when answers exist but the chair failed (text and json)", async () => {
    const a = harness({ failChair: true });
    expect(await runCommand(parseArgs(["q", "--chairman", "claude", "--members", "claude,codex", "--no-save"]), a.deps)).toBe(3);
    const line = a.out().split("\n").find((l) => l.startsWith("── no verdict:"))!;
    expect(line).toContain("claude, codex");
    expect(a.out().indexOf("── no verdict:")).toBeLessThan(a.out().indexOf("── usage ──"));
    const b = harness({ failChair: true });
    expect(await runCommand(parseArgs(["q", "--json", "--chairman", "claude", "--members", "claude,codex", "--no-save"]), b.deps)).toBe(3);
    expect(JSON.parse(b.out()).verdict).toBeNull();
  });

  it("a signal before the deadline stays a cancel even if shutdown outlasts the deadline", async () => {
    const slowStop: CouncilMember = {
      id: "gemini", name: "gemini",
      async *ask(_p, signal) {
        // Ctrl-C mid-run: call the handler run.ts installed (a real signal can't target this worker).
        const l = process.listeners("SIGINT");
        (l[l.length - 1] as (s: string) => void)("SIGINT");
        expect(signal.aborted).toBe(true);
        await new Promise((r) => setTimeout(r, 500)); // still shutting down when the deadline fires
        throw new MemberError("gemini", "cancelled", "aborted");
      },
    };
    const h = harness({
      roster: (ids) => ids.map((id) => id === "gemini" ? slowStop : mockMember({ id, respond: () => `answer from ${id}` })),
    });
    const args = { ...parseArgs(["q", "--quick", "--members", "codex,gemini"]), deadline: 0.3 };
    const prevCode = process.exitCode;
    try {
      expect(await runCommand(args, h.deps)).toBe(130);
      expect(h.out()).not.toContain("deadline reached");
      expect(existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")) : []).toEqual([]);
    } finally { process.exitCode = prevCode; }
  });

  it("a deadline during ranking keeps the answers: exit 3, no_verdict", async () => {
    const h = harness({
      roster: (ids) => ids.map((id): CouncilMember => ({
        id, name: id,
        async *ask(prompt, signal) {
          if (!prompt.includes('"ranking"')) { yield `answer from ${id}`; return; }
          await new Promise<void>((res) => signal.addEventListener("abort", () => res(), { once: true }));
          throw new MemberError(id, "cancelled", "aborted");
        },
      })),
    });
    const args = { ...parseArgs(["q", "--rounds", "0", "--members", "claude,codex,gemini"]), deadline: 0.3 };
    expect(await runCommand(args, h.deps)).toBe(3);
    const files = readdirSync(join(home, "runs")).filter((f) => f.endsWith(".json"));
    const rec = JSON.parse(readFileSync(join(home, "runs", files[0]), "utf8"));
    expect(rec.transcript.outcome).toBe("no_verdict");
  });

  it("deadline aborts the run, keeps answers, exits 3 and saves", async () => {
    let aborted = false;
    const hang: CouncilMember = {
      id: "gemini", name: "gemini",
      async *ask(_p, signal) {
        await new Promise<void>((res) => signal.addEventListener("abort", () => res(), { once: true }));
        aborted = true;
        throw new MemberError("gemini", "cancelled", "aborted");
      },
    };
    const h = harness({
      roster: (ids) => ids.map((id) => id === "gemini" ? hang : mockMember({ id, respond: () => `answer from ${id}` })),
    });
    const args = { ...parseArgs(["q", "--quick", "--members", "codex,gemini"]), deadline: 0.3 };
    expect(await runCommand(args, h.deps)).toBe(3);
    expect(aborted).toBe(true);
    expect(h.out()).toContain("[codex]");
    expect(h.out()).toContain("answer from codex");
    expect(h.out()).toContain("── no verdict: deadline reached after 0.3s; answers above from codex ──");
    const files = readdirSync(join(home, "runs")).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const rec = JSON.parse(readFileSync(join(home, "runs", files[0]), "utf8"));
    expect(rec.transcript.quick).toBe(true);
    expect(rec.transcript.error).toBe("deadline reached after 0.3s");
    expect(rec.deadlineSec).toBe(0.3);
    expect(rec.transcript.outcome).toBe("no_verdict");
  });
});
