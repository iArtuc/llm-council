import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, MemberError, mockMember, writePolicy } from "@council/engine";
import type { RunDeps } from "../src/run.js";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

// When set, the policy read / attachment read first runs `during` (the deadline or a stop signal firing) and then fails.
const fault = vi.hoisted(() => ({ policy: undefined as undefined | (() => void), files: undefined as undefined | (() => void) }));
vi.mock("@council/engine", async (orig) => {
  const m = await orig<typeof import("@council/engine")>();
  return { ...m, readPolicy: async (...a: Parameters<typeof m.readPolicy>) => {
    if (!fault.policy) return m.readPolicy(...a);
    fault.policy();
    throw new m.PolicyError("policy file vanished");
  } };
});
vi.mock("../src/file-capture.js", async (orig) => {
  const m = await orig<typeof import("../src/file-capture.js")>();
  return { ...m, captureFilesAsync: async (...a: Parameters<typeof m.captureFilesAsync>) => {
    if (!fault.files) return m.captureFilesAsync(...a);
    fault.files();
    throw new m.FileCaptureError("--context-file a.ts: cannot read (EIO)");
  } };
});

// In-process main() with a stub `git` on PATH that hangs (ignoring SIGTERM) on one chosen call, else runs the real git.
// Only setTimeout/clearTimeout are faked, so the deadline fires on demand while the stub really runs.
const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const SIGS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const ZEROS = `sha256:${"0".repeat(64)}`;

let repo: string, bin: string, h: MainHarness;
let calls: { doctor: number; readiness: number; roster: number; ask: number };
const git = (...a: string[]) => execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gitLog = () => readFileSync(join(bin, "log"), "utf8").split("\n").filter(Boolean);

/** Hangs on `target`: top (--show-toplevel), ref (--verify), diff (the diff call); else runs the real git. Logs every call. */
function stubGit() {
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh", `bin="${bin}"`, 't=$(/bin/cat "$bin/target" 2>/dev/null)', 'echo "$*" >> "$bin/log"',
    'hang() { trap "" TERM; echo $$ > "$bin/pid"; exec /bin/sleep 30; }',
    'case "$t" in',
    '  top) case "$*" in *--show-toplevel*) hang;; esac;;',
    '  ref) case "$*" in *--verify*) hang;; esac;;',
    '  diff) case " $* " in *" diff "*) hang;; esac;;',
    "esac", `exec "${GIT}" "$@"`, "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(bin, "log"), "");
}
const setTarget = (t: string) => writeFileSync(join(bin, "target"), t);

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "rdl-repo-")));
  bin = realpathSync(mkdtempSync(join(tmpdir(), "rdl-bin-")));
  h = createHarness();
  stubGit();
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "const x = 1;\n");
  git("add", "."); git("commit", "-qm", "base");
  writeFileSync(join(repo, "a.ts"), "const x = 2;\n");
  calls = { doctor: 0, readiness: 0, roster: 0, ask: 0 };
});
afterEach(() => { fault.policy = fault.files = undefined; vi.useRealTimers(); vi.restoreAllMocks(); for (const d of [repo, bin]) rmSync(d, { recursive: true, force: true }); h.cleanup(); });

const deps = (): Partial<RunDeps> => ({
  doctor: async (ids) => { calls.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
  readiness: async () => { calls.readiness++; return []; },
  roster: (ids) => { calls.roster++; return ids.map((id) => mockMember({ id, respond: () => { calls.ask++; return "x"; } })); },
});

async function pidFile(): Promise<number> {
  const file = join(bin, "pid");
  const until = Date.now() + 8000;
  while (!existsSync(file) || !readFileSync(file, "utf8").trim()) {
    if (Date.now() > until) throw new Error("the stub git never started");
    await new Promise((r) => setImmediate(r));
  }
  return Number(readFileSync(file, "utf8"));
}

/** Runs `argv` with the stub hanging on `target`, then ends it with `end` (the fake deadline, or a stop signal). */
async function hung(target: string, argv: string[], end: "deadline" | "SIGINT" = "deadline") {
  setTarget(target);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const on = vi.spyOn(process, "on"), off = vi.spyOn(process, "off");
  const listeners = Object.fromEntries(SIGS.map((s) => [s, process.listenerCount(s)]));
  const p = h.run(argv, { cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" }, deps: deps() });
  const pid = await Promise.race([pidFile(), p.then((r) => { throw new Error(`run ended first: ${JSON.stringify(r)} log=${gitLog().join(" | ")}`); })]);
  if (end === "deadline") vi.advanceTimersByTime(10_000);
  else process.emit("SIGINT", "SIGINT");
  const r = await p;
  const signalCalls = (spy: typeof on) => spy.mock.calls.filter(([e]) => (SIGS as readonly unknown[]).includes(e)).length;
  expect(vi.getTimerCount(), "timers").toBe(0);
  expect(signalCalls(on), "every installed stop handler is removed by the run itself").toBe(signalCalls(off));
  expect(Object.fromEntries(SIGS.map((s) => [s, process.listenerCount(s)]))).toEqual(listeners);
  expect(alive(pid), "the stub git is killed and reaped").toBe(false);
  expect([calls.doctor, calls.readiness, calls.roster, calls.ask], "no probe, roster or ask").toEqual([0, 0, 0, 0]);
  expect(existsSync(join(h.home, "runs")), "no run record").toBe(false);
  return r;
}

describe("review preparation deadline", () => {
  const stages: Array<[string, string, string[]]> = [
    ["workspace discovery", "top", ["review", "--diff", "--deadline", "10", "--members", "claude"]],
    ["ref resolution", "ref", ["review", "--diff", "main", "--deadline", "10", "--members", "claude"]],
    ["capture", "diff", ["review", "--diff", "--deadline", "10", "--members", "claude"]],
  ];
  for (const [name, target, argv] of stages) {
    it(`an ordinary run stalled in ${name} ends at the deadline: exit 1, nothing dispatched`, async () => {
      const r = await hung(target, argv);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("deadline reached after 10s");
      expect(r.stderr).not.toContain("DEADLINE:");
      expect(r.stderr).not.toContain("timed out");
    });
  }

  it("a plain preview stalled in capture reports the deadline the same way", async () => {
    const r = await hung("diff", ["review", "--diff", "--preview", "--deadline", "10"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("deadline reached after 10s");
    expect(r.stderr).not.toContain("DEADLINE:");
  });

  it("a structured preview stalled in capture prints a blocked DEADLINE plan; stalled in discovery it prints only the stderr line", async () => {
    const cap = await hung("diff", ["review", "--diff", "--preview", "--json", "--deadline", "10"]);
    expect(cap.code).toBe(1);
    expect(cap.stderr).toContain("DEADLINE: deadline reached after 10s");
    expect(JSON.parse(cap.stdout).blockers[0].code).toBe("DEADLINE");
    rmSync(join(bin, "pid"), { force: true });
    vi.useRealTimers();
    const disc = await hung("top", ["review", "--diff", "--preview", "--json", "--deadline", "10"]);
    expect(disc.code).toBe(1);
    expect(disc.stdout).toBe("");
    expect(disc.stderr).toContain("DEADLINE: deadline reached after 10s");
  });

  it("a guarded run stalled in capture reports the deadline, never a fingerprint mismatch", async () => {
    const r = await hung("diff", ["review", "--diff", "--require-fingerprint", ZEROS, "--deadline", "10"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("DEADLINE: deadline reached after 10s");
    expect(r.stderr).not.toContain("fingerprint mismatch");
  });

  it("a stop signal during capture keeps its exit code, kills the stub and dispatches nothing", async () => {
    const r = await hung("diff", ["review", "--diff", "--members", "claude"], "SIGINT");
    expect(r.code).toBe(130);
  });

  it("the workspace policy is read before any capture", async () => {
    await writePolicy(h.policyHome, repo, { localOnly: false, noSave: false });
    for (const f of readdirSync(join(h.policyHome, ".council-workspace-policies"))) writeFileSync(join(h.policyHome, ".council-workspace-policies", f), "{nope");
    const r = await h.run(["review", "--diff", "--members", "claude"], { cwd: repo, path: bin, deps: deps() });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Cannot verify workspace policy");
    expect(gitLog().filter((l) => / diff /.test(` ${l} `))).toEqual([]);
  });

  describe("a read that fails after the run was cancelled reports the cancellation, not a refusal", () => {
    const deadline = () => vi.advanceTimersByTime(10_000);
    const sigint = () => { process.emit("SIGINT", "SIGINT"); };
    const go = (argv: string[]) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return h.run(argv, { cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" }, deps: deps() });
    };
    const nothingRan = () => expect([calls.doctor, calls.readiness, calls.roster, calls.ask]).toEqual([0, 0, 0, 0]);

    it("policy read: deadline exits 1, a stop signal keeps its code", async () => {
      fault.policy = deadline;
      const d = await go(["review", "--diff", "--deadline", "10", "--members", "claude"]);
      expect([d.code, d.stderr.includes("deadline reached after 10s"), d.stderr.includes("Cannot verify")]).toEqual([1, true, false]);
      fault.policy = sigint;
      const s = await go(["review", "--diff", "--members", "claude"]);
      expect([s.code, s.stderr.includes("Cannot verify")]).toEqual([130, false]);
      nothingRan();
    });

    it("policy read failing without a cancellation still exits 2", async () => {
      fault.policy = () => {};
      const r = await go(["review", "--diff", "--members", "claude"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("Cannot verify workspace policy (policy file vanished)");
    });

    it("attachment read: deadline exits 1 (ordinary run and structured preview), a stop signal keeps its code", async () => {
      fault.files = deadline;
      const d = await go(["review", "--diff", "--context-file", "a.ts", "--deadline", "10", "--members", "claude"]);
      expect([d.code, d.stderr.includes("deadline reached after 10s"), d.stderr.includes("EIO")]).toEqual([1, true, false]);
      const j = await go(["review", "--diff", "--context-file", "a.ts", "--preview", "--json", "--deadline", "10"]);
      expect([j.code, j.stderr.includes("DEADLINE: deadline reached after 10s"), j.stderr.includes("CAPTURE_REFUSED")]).toEqual([1, true, false]);
      fault.files = sigint;
      const s = await go(["review", "--diff", "--context-file", "a.ts", "--preview", "--members", "claude"]);
      expect([s.code, s.stderr.includes("EIO")]).toEqual([130, false]);
      nothingRan();
    });

    it("attachment read failing without a cancellation is still refused", async () => {
      fault.files = () => {};
      const r = await go(["review", "--diff", "--context-file", "a.ts", "--members", "claude"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("cannot read (EIO)");
    });
  });
});

describe("deadline during a full review", () => {
  type Kind = "opening" | "ballot" | "chair";
  const kindOf = (p: string): Kind | "debate" =>
    p.includes("You are the chairman") ? "chair" : p.includes('"ranking"') ? "ballot" : p.includes('"rebuttal"') ? "debate" : "opening";

  /** Three stubs; the first `kind` call of `victim` waits until `release` runs its reply (a held call). */
  function stalled(kind: Kind, victim: string) {
    const asked: Array<{ id: string; kind: string }> = [];
    let started = false;
    let release!: (reply: () => string) => void;
    const gate = new Promise<() => string>((r) => { release = r; });
    const answer = (id: string, k: string, p: string): string => {
      if (k === "chair") return "## Verdict\nfine\n\n## Points of contention\nnone\n\n## Dissent\nNone.";
      if (k === "ballot") {
        const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
        return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
      }
      return `opening by ${id}`;
    };
    const roster = (ids: string[]): CouncilMember[] => ids.map((id) => ({
      id, name: id,
      async *ask(p: string) {
        const k = kindOf(p);
        asked.push({ id, kind: k });
        if (k === kind && id === victim && !started) { started = true; yield (await gate)(); return; }
        yield answer(id, k, p);
      },
    }));
    return { asked, release, roster, isStarted: () => started };
  }

  async function runHeld(kind: Kind, victim: string, late: () => string) {
    const st = stalled(kind, victim);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const on = vi.spyOn(process, "on"), off = vi.spyOn(process, "off");
    const p = h.run(["review", "--diff", "--deadline", "10", "--rounds", "0", "--members", "claude,codex,gemini"], {
      cwd: repo, path: bin, env: { OLLAMA_HOST: "http://127.0.0.1:11434" },
      deps: { doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })), roster: st.roster as never },
    });
    const until = Date.now() + 8000;
    while (!st.isStarted()) {
      if (Date.now() > until) throw new Error("the held call never started");
      await new Promise((r) => setImmediate(r));
    }
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); // let the other members finish
    vi.advanceTimersByTime(10_000);
    st.release(late);
    const r = await p;
    expect(vi.getTimerCount(), "timers").toBe(0);
    expect(on.mock.calls.filter(([e]) => (SIGS as readonly unknown[]).includes(e)).length).toBe(off.mock.calls.filter(([e]) => (SIGS as readonly unknown[]).includes(e)).length);
    const count = (k: string) => st.asked.filter((a) => a.kind === k).length;
    const files = readdirSync(join(h.home, "runs")).filter((f) => f.endsWith(".json"));
    return { r, count, asked: st.asked, record: files.length ? JSON.parse(readFileSync(join(h.home, "runs", files[0]), "utf8")) : undefined };
  }

  it("an opening held past the deadline starts no later stage and its late reply is dropped", async () => {
    const { r, count, record } = await runHeld("opening", "gemini", () => "LATE OPENING");
    expect(r.code).toBe(3);
    expect(r.stdout + r.stderr).toContain("deadline reached after 10s");
    expect([count("ballot"), count("debate"), count("chair")]).toEqual([0, 0, 0]);
    expect(record.deadlineSec).toBe(10);
    expect(JSON.stringify(record.transcript.answers)).not.toContain("LATE OPENING");
  });

  it("a stalled first ballot gets no retry after the deadline", async () => {
    const { r, count } = await runHeld("ballot", "codex", () => { throw new MemberError("codex", "exit", "late boom"); });
    expect(r.stdout + r.stderr).toContain("deadline reached after 10s");
    expect(count("ballot")).toBe(3);
    expect([count("debate"), count("chair")]).toEqual([0, 0]);
  });

  it("a stalled first chair attempt gets no fallback chair", async () => {
    const { r, count } = await runHeld("chair", "claude", () => { throw new MemberError("claude", "exit", "late boom"); });
    expect(r.stdout + r.stderr).toContain("deadline reached after 10s");
    expect(count("chair")).toBe(1);
  });
});
