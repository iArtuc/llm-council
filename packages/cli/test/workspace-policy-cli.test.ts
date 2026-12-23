import { describe, it, vi, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRunRecord, mockMember, saveRun } from "@council/engine";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { main } from "../src/main.js";
import { runCommand, type RunDeps } from "../src/run.js";
import { parseArgs } from "../src/args.js";
import { stubStdin } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => mkdtempSync(join(tmpdir(), p));
let home: string, polHome: string, bin: string, repo: string, link: string;
let savedPath: string | undefined, savedHome: string | undefined;

let restoreStdin: () => void;
beforeEach(() => {
  restoreStdin = stubStdin();
  vi.stubEnv("OLLAMA_HOST", "http://127.0.0.1:11434"); // a developer's remote OLLAMA_HOST must not leak into local-only routing
  home = mk("council-wp-home-"); polHome = mk("council-wp-pol-"); bin = mk("council-wp-bin-"); repo = mk("council-wp-repo-");
  symlinkSync(GIT, join(bin, "git"));
  execFileSync(GIT, ["init", "-q"], { cwd: repo });
  mkdirSync(join(repo, "sub"));
  link = join(tmpdir(), `council-wp-link-${process.pid}`);
  symlinkSync(repo, link);
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  vi.unstubAllEnvs();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  for (const d of [home, polHome, bin, repo]) rmSync(d, { recursive: true, force: true });
  rmSync(link, { force: true });
});

function harness(cwd = repo) {
  const out: string[] = [], err: string[] = [], rosters: string[][] = [];
  const calls = { doctor: 0, verify: 0, localRoster: [] as string[][] };
  const deps: RunDeps = {
    roster: (ids) => {
      rosters.push(ids);
      return ids.map((id) => mockMember({ id, respond: (p) => (p.includes("council chairman") ? `VERDICT by ${id}` : `answer from ${id}`) }));
    },
    doctor: async (ids) => { calls.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
    cwd, out: (s) => out.push(s), err: (s) => err.push(s), policyHome: polHome,
    localOllama: {
      verify: async () => { calls.verify++; },
      roster: (ids) => { calls.localRoster.push(ids); return ids.map((id) => mockMember({ id, respond: (p) => (p.includes("council chairman") ? `VERDICT by ${id}` : `answer from ${id}`) })); },
    },
  };
  return { deps, out, err, rosters, calls };
}
const USAGE = "Usage: council workspace policy [--local-only] [--no-save] [--clear]";

describe("council workspace policy", () => {
  it("See it run: set, show, then a hosted-only run is refused before any probe", async () => {
    const h = harness();
    expect(await main(["workspace", "policy", "--local-only", "--no-save"], h.deps)).toBe(0);
    expect(h.out).toContain(`Workspace policy for ${realpathSync(repo)} set to --local-only --no-save`);
    expect(await main(["workspace", "policy"], h.deps)).toBe(0);
    expect(h.out).toContain(`Workspace policy for ${realpathSync(repo)} is --local-only --no-save`);
    expect(await main(["q", "--members", "claude"], h.deps)).toBe(2);
    expect(h.err.join("\n")).toContain("Workspace policy requires at least one local Ollama member");
    expect(h.calls.doctor).toBe(0);
  });

  it("refuses to set a policy when the account home is inside a git work tree", async () => {
    execFileSync(GIT, ["init", "-q"], { cwd: polHome }); // e.g. a dotfiles repo at ~
    const h = harness();
    expect(await main(["workspace", "policy", "--local-only"], h.deps)).toBe(2);
    expect(h.err.join("\n")).toContain(`Cannot verify workspace policy (the policy store ${join(polHome, ".council-workspace-policies")} is inside a git work tree)`);
    expect(existsSync(join(polHome, ".council-workspace-policies"))).toBe(false);
  });

  it("refuses to set a policy when the store directory itself is a git work tree", async () => {
    const store = join(polHome, ".council-workspace-policies");
    mkdirSync(store, { mode: 0o700 }); chmodSync(store, 0o700);
    execFileSync(GIT, ["init", "-q"], { cwd: store });
    const h = harness();
    expect(await main(["workspace", "policy", "--no-save"], h.deps)).toBe(2);
    expect(h.err.join("\n")).toContain("is inside a git work tree");
  });

  it("replaces, clears (idempotent) and reports unset", async () => {
    const h = harness();
    await main(["workspace", "policy", "--local-only", "--no-save"], h.deps);
    await main(["workspace", "policy", "--no-save"], h.deps);
    await main(["workspace", "policy"], h.deps);
    expect(h.out.at(-1)).toBe(`Workspace policy for ${realpathSync(repo)} is --no-save`);
    expect(await main(["workspace", "policy", "--clear"], h.deps)).toBe(0);
    expect(h.out.at(-1)).toBe(`Workspace policy for ${realpathSync(repo)} cleared`);
    expect(readdirSync(join(polHome, ".council-workspace-policies"))).toEqual([]);
    expect(await main(["workspace", "policy", "--clear"], h.deps)).toBe(0);
    expect(h.out.at(-1)).toContain("cleared");
    await main(["workspace", "policy"], h.deps);
    expect(h.out.at(-1)).toBe(`Workspace policy for ${realpathSync(repo)} is unset`);
  });

  it("bad syntax exits 2 with the usage line", async () => {
    for (const argv of [["workspace", "policy", "--bogus"], ["workspace", "policy", "--clear", "--no-save"], ["workspace", "frob"], ["workspace", "policy", "--no-save", "--no-save"]]) {
      const h = harness();
      expect(await main(argv, h.deps)).toBe(2);
      expect(h.err).toContain(USAGE);
    }
  });

  it("a symlinked path and a subdirectory share the repo's policy", async () => {
    await main(["workspace", "policy", "--no-save"], harness().deps);
    for (const cwd of [link, join(repo, "sub")]) {
      const h = harness(cwd);
      await main(["workspace", "policy"], h.deps);
      expect(h.out).toEqual([`Workspace policy for ${realpathSync(repo)} is --no-save`]);
    }
  });

  it("an unresolvable workspace exits 2 when any policy exists", async () => {
    await main(["workspace", "policy", "--local-only"], harness().deps);
    process.env.PATH = "/nonexistent";
    const h = harness(join(repo, "sub"));
    expect(await main(["q", "--members", "local-qwen"], h.deps)).toBe(2);
    expect(h.err.join("\n")).toContain("Cannot verify workspace policy (cannot resolve workspace:");
  });

  it("set and show exit 2 when the workspace cannot be resolved, storing nothing", async () => {
    process.env.PATH = "/nonexistent";
    for (const argv of [["workspace", "policy", "--local-only"], ["workspace", "policy"]]) {
      const h = harness(join(repo, "sub"));
      expect(await main(argv, h.deps)).toBe(2);
      expect(h.err.join("\n")).toContain("Cannot verify workspace policy (cannot resolve workspace:");
      expect(h.out).toEqual([]);
    }
    expect(existsSync(join(polHome, ".council-workspace-policies"))).toBe(false);
  });

  it("an unsafe policy file exits 2", async () => {
    const h = harness();
    await main(["workspace", "policy", "--local-only"], h.deps);
    const dir = join(polHome, ".council-workspace-policies");
    chmodSync(join(dir, readdirSync(dir)[0]), 0o644);
    expect(await main(["q"], h.deps)).toBe(2);
    expect(h.err.join("\n")).toContain("Cannot verify workspace policy (");
  });
});

const runsDir = () => join(home, "runs");
const saved = () => (existsSync(runsDir()) ? readdirSync(runsDir()) : []);
async function setPolicy(flags: string[], h = harness()) { expect(await main(["workspace", "policy", ...flags], h.deps)).toBe(0); }

describe("policy enforcement in runs", () => {
  it("local-only: --members and a profile each run only local members on the local path, chair voted", async () => {
    await setPolicy(["--local-only"]);
    let h = harness();
    expect(await main(["q", "--members", "claude,local-qwen", "--chairman", "claude"], h.deps)).toBe(0);
    expect(h.calls.localRoster).toEqual([["local-qwen"]]);
    expect(h.rosters).toEqual([]);
    expect(h.calls.doctor).toBe(0);
    expect(h.err.join("\n")).toContain("note: workspace policy: claude left out (not local)");
    expect(h.err.join("\n")).toContain("Workspace policy active: members=local-qwen chair=voted save=on");
    const { saveProfile } = await import("@council/engine");
    await saveProfile({ name: "p", savedAt: "2026-12-01T00:00:00.000Z", members: ["claude", "codex", "local-qwen"] } as any);
    for (const argv of [["q", "--profile", "p"], ["profile", "load", "p", "q"]]) {
      h = harness();
      await main(argv, h.deps);
      expect(h.calls.localRoster).toEqual([["local-qwen"]]);
      expect(h.rosters).toEqual([]);
      expect(h.calls.doctor).toBe(0);
    }
  });

  it("an unverifiable OLLAMA_HOST exits 2 before verify or roster", async () => {
    await setPolicy(["--local-only"]);
    const h = harness();
    process.env.OLLAMA_HOST = "http://10.0.0.5:11434";
    try { expect(await main(["q", "--members", "local-qwen"], h.deps)).toBe(2); } finally { delete process.env.OLLAMA_HOST; }
    expect(h.err.join("\n")).toContain("Workspace policy could not verify local Ollama (");
    expect(h.calls.verify).toBe(0);
    expect(h.calls.localRoster).toEqual([]);
  });

  describe("real HTTP path", () => {
    let srv: Server; let gen: number; let mode: string; const hits: string[] = [];
    beforeEach(async () => {
      gen = 0; mode = "ok";
      srv = createServer((req, res) => {
        let b = ""; req.on("data", (c) => (b += c));
        req.on("end", () => {
          hits.push(req.url!);
          const j = (c: number, v: unknown) => { res.writeHead(c); res.end(JSON.stringify(v)); };
          if (req.url === "/api/status") return mode === "redirect" ? (res.writeHead(302, { location: "/x" }), res.end()) : j(200, { cloud: { disabled: mode !== "cloud" } });
          if (req.url === "/api/show") return mode === "remote" ? j(200, { remote_host: "x" }) : mode === "missing" ? j(404, {}) : j(200, { details: {} });
          if (req.url === "/api/generate") { gen++; res.writeHead(200); const body = JSON.parse(b); const labels = JSON.parse(/\{"ranking": (\[[^\]]*\])/.exec(body.prompt)?.[1] ?? "[]") as string[];
            const t = body.format === "json" ? JSON.stringify({ ranking: labels, critiques: Object.fromEntries(labels.map((l) => [l, "ok"])) }) : body.prompt.includes("council chairman") ? "VERDICT" : "ans";
            return res.end(JSON.stringify({ response: t, done: true }) + "\n"); }
          j(404, {});
        });
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      process.env.OLLAMA_HOST = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    });
    afterEach(() => { delete process.env.OLLAMA_HOST; srv.close(); });
    const real = () => { const h = harness(); delete (h.deps as any).localOllama; return h; };

    it("each verification failure exits 2 with zero generate calls", async () => {
      await setPolicy(["--local-only"]);
      for (const m of ["cloud", "remote", "missing", "redirect"]) {
        mode = m;
        const h = real();
        expect(await main(["q", "--members", "local-qwen"], h.deps), m).toBe(2);
        expect(h.err.join("\n")).toContain("Workspace policy could not verify local Ollama (");
        if (m === "missing" || m === "remote") expect(h.err.join("\n")).toContain("qwen3.5:27b");
      }
      expect(gen).toBe(0);
    });

    it("a verified server serves every stage and no ollama process is spawned", async () => {
      await setPolicy(["--local-only"]);
      const marker = join(bin, "ran");
      writeFileSync(join(bin, "ollama"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      const h = real();
      const code = await main(["q", "--members", "local-qwen,local-gemma,local-deepseek", "--rounds", "1"], h.deps);
      expect(code, h.err.join("\n") + h.out.join("\n")).toBe(0);
      expect(gen).toBeGreaterThanOrEqual(3 + 3 + 3 + 1);
      expect(existsSync(marker)).toBe(false);
      expect(h.calls.doctor).toBe(0);
    });
  });

  it("no-save: verdict, deadline and total failure leave no run files", async () => {
    await setPolicy(["--no-save"]);
    let h = harness();
    expect(await main(["q", "--members", "claude,codex"], h.deps)).toBe(0);
    expect(h.err.join("\n")).toContain("Workspace policy active: members=claude,codex chair=claude save=off");
    h = harness();
    h.deps.roster = (ids) => ids.map((id) => ({
      id, name: id,
      async *ask(_p: string, signal: AbortSignal) { await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })); yield ""; },
    }));
    await runCommand({ ...parseArgs(["q", "--members", "claude,codex"]), deadline: 0.3 }, h.deps);
    h = harness();
    h.deps.roster = (ids) => ids.map((id) => mockMember({ id, respond: () => { throw new Error("boom"); } }));
    expect(await main(["q", "--members", "claude,codex"], h.deps)).not.toBe(0);
    expect(saved()).toEqual([]);
  });

  it("--file runs obey the policy: local-only, no-save, and policy before capture", async () => {
    writeFileSync(join(repo, "a.ts"), "x");
    await setPolicy(["--local-only"]);
    let h = harness();
    expect(await main(["review", "q", "--file", "a.ts", "--members", "claude,local-qwen"], h.deps)).toBe(0);
    expect(h.calls.localRoster).toEqual([["local-qwen"]]);
    expect(h.rosters).toEqual([]);
    expect(h.calls.doctor).toBe(0);
    await setPolicy(["--no-save"]);
    const before = saved().length;
    h = harness();
    expect(await main(["review", "q", "--file", "a.ts", "--members", "claude,codex"], h.deps)).toBe(0);
    expect(saved().length).toBe(before);
  });

  it("a corrupt policy is reported before any --file is read", async () => {
    await setPolicy(["--local-only"]);
    const dir = join(polHome, ".council-workspace-policies");
    chmodSync(join(dir, readdirSync(dir)[0]), 0o644);
    for (const extra of [[], ["--preview"]]) {
      const h = harness();
      expect(await main(["review", "q", "--file", "missing.md", ...extra], h.deps)).toBe(2);
      expect(h.err.join("\n")).toContain("Cannot verify workspace policy");
      expect(h.err.join("\n")).not.toContain('--file "missing.md"');
    }
  });

  it("follow refuses a files run from another workspace", async () => {
    await saveRun(buildRunRecord(
      { runId: "run-files", question: "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [] },
      { timestamp: "2026-12-01T00:00:00.000Z", mode: "review", effort: "low", members: ["claude", "codex"], workspace: "/elsewhere", artifact: "=== FILE ...", artifactSource: { kind: "files", files: [{ path: "a", bytes: 1, chars: 1 }] } }));
    await setPolicy(["--no-save"]);
    const h = harness();
    expect(await main(["follow", "--run", "run-files", "why?"], h.deps)).toBe(2);
    expect(h.err).toContain("Workspace policy: follow only runs from this workspace");
  });

  it("follow in a policy workspace refuses a parent from another workspace, accepts the latest from here", async () => {
    const ws = realpathSync(repo);
    const seed = (runId: string, workspace?: string) => saveRun(buildRunRecord(
      { runId, question: "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [] },
      { timestamp: "2026-12-01T00:00:00.000Z", mode: "ask", effort: "low", members: ["claude", "codex"], ...(workspace ? { workspace } : {}) }));
    await seed("run-other", "/elsewhere"); await seed("run-none");
    await setPolicy(["--no-save"]);
    for (const id of ["run-other", "run-none"]) {
      const h = harness();
      expect(await main(["follow", "--run", id, "why?"], h.deps)).toBe(2);
      expect(h.err).toContain("Workspace policy: follow only runs from this workspace");
    }
    await seed("run-here", ws);
    const h = harness();
    expect(await main(["follow", "why?"], h.deps)).toBe(0);
    expect(h.err.join("\n")).toContain("following run-here");
  });

  it("follow --run refuses a parent whose own workspace has a policy, from an unrestricted workspace", async () => {
    const other = mk("council-wp-other-");
    execFileSync(GIT, ["init", "-q"], { cwd: other });
    const seed = (runId: string, workspace?: string) => saveRun(buildRunRecord(
      { runId, question: "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [] },
      { timestamp: "2026-12-01T00:00:00.000Z", mode: "ask", effort: "low", members: ["claude", "codex"], artifact: "SECRET", ...(workspace ? { workspace } : {}) }));
    try {
      await seed("run-sib", realpathSync(other)); await seed("run-anon");
      await setPolicy(["--local-only"], harness(other));
      let h = harness();
      expect(await main(["follow", "--run", "run-sib", "why?"], h.deps)).toBe(2);
      expect(h.err).toContain(`Workspace policy: follow run-sib from its own workspace (${realpathSync(other)})`);
      expect(h.calls.doctor).toBe(0);
      h = harness();
      expect(await main(["follow", "--run", "run-anon", "why?"], h.deps)).toBe(2);
      expect(h.err).toContain("Workspace policy: follow run-anon from its own workspace (unknown)");
      // An unverifiable policy for the parent's workspace refuses too.
      const dir = join(polHome, ".council-workspace-policies");
      chmodSync(join(dir, readdirSync(dir)[0]), 0o644);
      h = harness();
      expect(await main(["follow", "--run", "run-sib", "why?"], h.deps)).toBe(2);
      expect(h.err).toContain(`Workspace policy: follow run-sib from its own workspace (${realpathSync(other)})`);
      // Once that workspace has no policy, following it from here works as before.
      rmSync(dir, { recursive: true, force: true });
      h = harness();
      expect(await main(["follow", "--run", "run-sib", "why?"], h.deps)).toBe(0);
      expect(h.rosters).toEqual([["claude", "codex"]]);
    } finally { rmSync(other, { recursive: true, force: true }); }
  });

  it("diff runs in a policy workspace capture with --no-textconv", async () => {
    const g = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "hello\n"); writeFileSync(join(repo, ".gitattributes"), "*.txt diff=up\n");
    g("add", "."); g("commit", "-qm", "i"); g("config", "diff.up.textconv", "tr a-z A-Z <");
    writeFileSync(join(repo, "a.txt"), "hello\nworld\n");
    await setPolicy(["--no-save"]);
    const h = harness();
    const seen: string[] = [];
    h.deps.roster = (ids) => ids.map((id) => mockMember({ id, respond: (p) => { seen.push(p); return "x"; } }));
    await main(["review", "--diff", "--members", "claude,codex"], h.deps);
    expect(seen.join("\n")).toContain("+world");
    expect(seen.join("\n")).not.toContain("+WORLD");
  });
});

describe("diff capture env", () => {
  it("a policy run ignores inherited GIT_DIR/GIT_WORK_TREE when picking the ref and capturing", async () => {
    const commit = (cwd: string, f: string, c: string) => {
      const g = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd });
      writeFileSync(join(cwd, f), c); g("add", "."); g("commit", "-qm", "i");
      return g;
    };
    commit(repo, "a.txt", "hello\n");
    writeFileSync(join(repo, "a.txt"), "hello\nmine\n");
    const other = mk("council-wp-other-");
    execFileSync(GIT, ["init", "-q"], { cwd: other });
    commit(other, "o.txt", "o\n")("tag", "otherref");
    writeFileSync(join(other, "o.txt"), "o\nTHEIRS\n");
    await setPolicy(["--no-save"]);
    const h = harness();
    const seen: string[] = [];
    h.deps.roster = (ids) => ids.map((id) => mockMember({ id, respond: (p) => { seen.push(p); return "x"; } }));
    process.env.GIT_DIR = join(other, ".git"); process.env.GIT_WORK_TREE = other;
    try {
      await main(["review", "--diff", "otherref", "--members", "claude,codex"], h.deps);
    } finally { delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE; rmSync(other, { recursive: true, force: true }); }
    expect(seen.join("\n")).toContain("+mine");
    expect(seen.join("\n")).not.toContain("THEIRS");
    expect(seen.join("\n")).toContain("otherref"); // a question word here, not a ref of the other repo
  });
  it("an unprotected run captures this workspace even when GIT_DIR/GIT_WORK_TREE point at a policy sibling", async () => {
    const commit = (cwd: string, f: string, c: string) => {
      const g = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd });
      writeFileSync(join(cwd, f), c); g("add", "."); g("commit", "-qm", "i");
    };
    commit(repo, "a.txt", "hello\n");
    writeFileSync(join(repo, "a.txt"), "hello\nmine\n");
    const other = mk("council-wp-other-");
    execFileSync(GIT, ["init", "-q"], { cwd: other });
    commit(other, "o.txt", "o\n");
    writeFileSync(join(other, "o.txt"), "o\nTHEIRS\n");
    await setPolicy(["--local-only"], harness(other));
    const h = harness();
    const seen: string[] = [];
    h.deps.roster = (ids) => ids.map((id) => mockMember({ id, respond: (p) => { seen.push(p); return "x"; } }));
    process.env.GIT_DIR = join(other, ".git"); process.env.GIT_WORK_TREE = other;
    try {
      expect(await main(["review", "--diff", "--members", "claude,codex"], h.deps)).toBe(0);
    } finally { delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE; rmSync(other, { recursive: true, force: true }); }
    expect(seen.join("\n")).toContain("+mine");
    expect(seen.join("\n")).not.toContain("THEIRS");
  });
});

describe("eval and TUI gates", () => {
  it("refuse the review suite in a policy workspace before any probe, dry run or not", async () => {
    await setPolicy(["--no-save"]);
    for (const flag of ["--dry-run", "--yes"]) {
      const h = harness();
      expect(await main(["eval", "--suite", "review", flag], h.deps)).toBe(2);
      expect(h.err).toContain("council eval is disabled by workspace policy. Use the CLI from this workspace.");
      expect(h.calls.doctor).toBe(0);
      expect(h.out).toEqual([]);
      expect(readdirSync(home)).toEqual([]);
    }
  });

  it("refuse a selected review eval in a policy workspace", async () => {
    await setPolicy(["--no-save"]);
    const h = harness();
    expect(await main(["eval", "--suite", "review", "--fixture", "r05", "--arms", "solo", "--members", "local-qwen", "--dry-run"], h.deps)).toBe(2);
    expect(h.err).toContain("council eval is disabled by workspace policy. Use the CLI from this workspace.");
    expect(h.calls.doctor).toBe(0);
    expect(h.out).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
  });

  it("refuse in a policy workspace with the surface message", async () => {
    await setPolicy(["--no-save"]);
    let h = harness();
    expect(await main(["eval", "--dry-run"], h.deps)).toBe(2);
    expect(h.err).toContain("council eval is disabled by workspace policy. Use the CLI from this workspace.");
    h = harness();
    expect(await main([], h.deps, true)).toBe(2);
    expect(h.err).toContain("Interactive mode is disabled by workspace policy. Use the CLI from this workspace.");
  });
});
