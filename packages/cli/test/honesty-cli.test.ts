import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, DoctorResult, MemberError, mockMember } from "@council/engine";
import { parseArgs } from "../src/args.js";
import { runCommand, RunDeps } from "../src/run.js";
import { stubStdin } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
let home: string;
let savedPath: string | undefined, savedHome: string | undefined;
let restoreStdin: () => void;
beforeEach(() => {
  restoreStdin = stubStdin();
  home = mkdtempSync(join(tmpdir(), "council-honesty-"));
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = home; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

interface H { failAnswer?: string[]; failRank?: string[]; failChair?: boolean; doctor?: (ids: string[]) => DoctorResult[]; roster?: (ids: string[]) => CouncilMember[]; cwd?: string }
function harness(o: H = {}) {
  let out = "", err = "";
  const order: ["out" | "err", string][] = [];
  const prompts: string[] = [];
  let rosterCalls = 0;
  const deps: RunDeps = {
    roster: (ids) => {
      rosterCalls++;
      return o.roster ? o.roster(ids) : ids.map((id) => mockMember({
        id,
        respond: (prompt) => {
          prompts.push(prompt);
          if (/chairman/i.test(prompt)) {
            if (o.failChair) throw new MemberError(id, "exit", "chair boom");
            return `VERDICT by ${id}`;
          }
          if (prompt.includes('"ranking"')) {
            if (o.failRank?.includes(id)) throw new MemberError(id, "exit", "rank boom");
            const labels = [...new Set([...prompt.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
            return JSON.stringify({ ranking: labels, critiques: Object.fromEntries(labels.map((l) => [l, "ok"])) });
          }
          if (o.failAnswer?.includes(id)) throw new MemberError(id, "exit", "answer boom");
          return `SECRETBODY from ${id}`;
        },
      }));
    },
    doctor: async (ids) => (o.doctor ? o.doctor(ids) : ids.map((memberId) => ({ memberId, ok: true }))),
    cwd: o.cwd ?? home, policyHome: home, // never the account's real policy store
    out: (s) => { out += s + "\n"; order.push(["out", s]); },
    err: (s) => { err += s + "\n"; order.push(["err", s]); },
  };
  return { deps, order, out: () => out, err: () => err, prompts, rosterCalls: () => rosterCalls };
}
const savedJson = () => {
  const f = readdirSync(join(home, "runs")).filter((x) => x.endsWith(".json"));
  return JSON.parse(readFileSync(join(home, "runs", f[0]), "utf8"));
};
const savedMd = () => readFileSync(join(home, "runs", readdirSync(join(home, "runs")).find((x) => x.endsWith(".md"))!), "utf8");

describe("runCommand honesty", () => {
  it("a skipped member leaves a labelled single-member answer", async () => {
    const h = harness({ doctor: (ids) => ids.map((memberId) => (memberId === "gemini" ? { memberId, ok: false, error: "not found" } : { memberId, ok: true })) });
    expect(await runCommand(parseArgs(["q", "--members", "claude,gemini"]), h.deps)).toBe(0);
    expect(h.err()).toContain("Skipped gemini: not found (install it, or leave it out of --members; see council doctor)");
    expect(h.out()).toContain("Single-member answer (claude)");
    expect(h.prompts.some((p) => /chairman/i.test(p) || p.includes('"ranking"'))).toBe(false);
    const md = savedMd();
    expect(md).toContain("## Run warnings");
    expect(md).toContain("## Single-member answer (claude)");
  });

  it("--members claude runs", async () => {
    const h = harness();
    expect(await runCommand(parseArgs(["q", "--members", "claude", "--no-save"]), h.deps)).toBe(0);
    expect(h.out()).toContain("Single-member answer (claude)");
  });

  it("a failing second member is reported on stderr", async () => {
    const h = harness({ failAnswer: ["codex"] });
    expect(await runCommand(parseArgs(["q", "--members", "claude,codex", "--no-save"]), h.deps)).toBe(0);
    expect(h.out()).toContain("Single-member answer (claude)");
    expect(h.err()).toContain("codex failed in answer (exit): answer boom");
  });

  it("all members failing: exit 1 and --json still prints one failed document", async () => {
    const h = harness({ failAnswer: ["claude", "codex"] });
    expect(await runCommand(parseArgs(["q", "--members", "claude,codex", "--json", "--no-save"]), h.deps)).toBe(1);
    expect(JSON.parse(h.out()).outcome).toBe("failed");
  });

  it("no working CLI: exit 1, no roster call, empty stdout (also --json)", async () => {
    for (const extra of [[], ["--json"]]) {
      const h = harness({ doctor: (ids) => ids.map((memberId) => ({ memberId, ok: false, error: "not found" })) });
      expect(await runCommand(parseArgs(["q", "--members", "claude,codex", "--no-save", ...extra]), h.deps)).toBe(1);
      expect(h.err()).toContain("Council failed: no working member CLIs");
      expect(h.rosterCalls()).toBe(0);
      expect(h.out()).toBe("");
    }
  });

  it("a rank failure followed by a verdict is council_verdict with stageFailures", async () => {
    const h = harness({ failRank: ["codex"] });
    expect(await runCommand(parseArgs(["q", "--members", "claude,codex,gemini", "--rounds", "0", "--json", "--no-save"]), h.deps)).toBe(0);
    const j = JSON.parse(h.out());
    expect(j.outcome).toBe("council_verdict");
    expect(j.stageFailures).toContainEqual(expect.objectContaining({ memberId: "codex", stage: "rank" }));
  });

  it("two usable answers and a failing chair: exit 3 no_verdict", async () => {
    const h = harness({ failChair: true });
    expect(await runCommand(parseArgs(["q", "--members", "claude,codex", "--json", "--no-save"]), h.deps)).toBe(3);
    expect(JSON.parse(h.out()).outcome).toBe("no_verdict");
  });

  it("--json: progress on stderr, bodies only in the one JSON document on stdout", async () => {
    const h = harness();
    expect(await runCommand(parseArgs(["q", "--members", "claude,codex,gemini", "--rounds", "0", "--json", "--no-save"]), h.deps)).toBe(0);
    expect(h.err()).toContain("=== answer ===");
    expect(h.err()).toContain("· queued:");
    const firstProgress = h.order.findIndex(([k, s]) => k === "err" && s.includes("=== answer ==="));
    const firstOut = h.order.findIndex(([k]) => k === "out");
    expect(firstProgress).toBeGreaterThanOrEqual(0);
    expect(firstProgress).toBeLessThan(firstOut);
    expect(h.err()).not.toContain("SECRETBODY");
    expect(h.err()).not.toContain("VERDICT by");
    const j = JSON.parse(h.out());
    expect(j.outcome).toBe("council_verdict");
    expect(j.skippedMembers).toEqual([]);
    expect(j.stageFailures).toEqual([]);
  });

  it("--json with an unknown member: exit 2, stdout empty", async () => {
    const h = harness();
    expect(await runCommand(parseArgs(["q", "--members", "nope", "--json"]), h.deps)).toBe(2);
    expect(h.out()).toBe("");
  });

  it("--json cancelled by a signal: stop code, no JSON, no saved run", async () => {
    const hang: CouncilMember = {
      id: "claude", name: "claude",
      async *ask(_p, signal) {
        const l = process.listeners("SIGINT");
        (l[l.length - 1] as (s: string) => void)("SIGINT");
        if (!signal.aborted) await new Promise<void>((res) => signal.addEventListener("abort", () => res(), { once: true }));
        throw new MemberError("claude", "cancelled", "aborted");
      },
    };
    const h = harness({ roster: (ids) => ids.map((id) => (id === "claude" ? hang : mockMember({ id, respond: () => "x" }))) });
    const prevCode = process.exitCode;
    try {
      expect(await runCommand(parseArgs(["q", "--members", "claude,codex", "--json"]), h.deps)).toBe(130);
      expect(h.out()).toBe("");
      expect(existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")) : []).toEqual([]);
    } finally { process.exitCode = prevCode; }
  });

  it("the heartbeat timer is cleared when a --json run ends", async () => {
    const made = new Set<unknown>(), cleared = new Set<unknown>();
    const si = globalThis.setInterval, ci = globalThis.clearInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((...a: Parameters<typeof si>) => { const t = si(...a); made.add(t); return t; }) as typeof si);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((t: any) => { cleared.add(t); return ci(t); }) as typeof ci);
    const h = harness();
    await runCommand(parseArgs(["q", "--members", "claude,codex", "--json", "--no-save"]), h.deps);
    expect(made.size).toBeGreaterThan(0);
    for (const t of made) expect(cleared.has(t)).toBe(true);
  });
});

describe("runCommand honesty --format pr", () => {
  it("a single-member diff review prints nothing on stdout and exits 3", async () => {
    const repo = mkdtempSync(join(tmpdir(), "council-honesty-repo-"));
    const bin = mkdtempSync(join(tmpdir(), "council-honesty-bin-"));
    try {
      symlinkSync(GIT, join(bin, "git"));
      const git = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo });
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "a.txt"), "a\n");
      git("add", "."); git("commit", "-qm", "i");
      writeFileSync(join(repo, "a.txt"), "a\nb\n");
      process.env.PATH = bin;
      const h = harness({ failAnswer: ["codex"], cwd: repo });
      expect(await runCommand(parseArgs(["review", "--diff", "--format", "pr", "--members", "claude,codex", "--no-save"]), h.deps)).toBe(3);
      expect(h.out()).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true });
    }
  });
});
