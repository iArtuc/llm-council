// In-process dispatcher harness: runs main() with temp homes, an EOF stdin, fail-closed providers and a
// process.exit sentinel, captures every output channel, and restores all process state afterwards.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { format } from "node:util";
import { vi } from "vitest";
import { main } from "../../src/main.js";
import type { RunDeps } from "../../src/run.js";

export const REPO_ROOT = resolve(__dirname, "../../../..");

class ExitSentinel extends Error {
  constructor(readonly code: number) { super(`process.exit(${code})`); }
}

/** Replaces process.stdin with a stream that delivers `text` (default nothing) then EOF; returns the restore function.
 *  In-process CLI tests use it so run.ts's 2 s first-byte wait on a silent stdin never runs. */
export function stubStdin(text?: string): () => void {
  const desc = Object.getOwnPropertyDescriptor(process, "stdin");
  // A fresh stream per read, so a test that runs the command twice never waits on an already-ended stdin.
  Object.defineProperty(process, "stdin", { configurable: true, get: () => Readable.from(text ? [Buffer.from(text)] : []) });
  return () => { if (desc) Object.defineProperty(process, "stdin", desc); else delete (process as { stdin?: unknown }).stdin; };
}

export interface RunOptions {
  /** Text stdin delivers before EOF (default: nothing, EOF at once). */
  stdin?: string;
  /** Working directory (default: the repo root, as the subprocess tests had). */
  cwd?: string;
  /** PATH for the run (default `/nonexistent`: no real CLI is reachable). */
  path?: string;
  /** Extra env vars; `undefined` deletes. */
  env?: Record<string, string | undefined>;
  /** Overrides of the fail-closed provider doubles and the other RunDeps. */
  deps?: Partial<RunDeps>;
  isTTY?: boolean;
}

export interface RunResult { code: number; stdout: string; stderr: string }

export interface MainHarness {
  /** Store home (COUNCIL_HOME) and policy home; both live until `cleanup()`. */
  home: string;
  policyHome: string;
  run(argv: string[], opts?: RunOptions): Promise<RunResult>;
  cleanup(): void;
}

const failClosed = (): Pick<RunDeps, "doctor" | "roster"> => ({
  doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: "not available in the test harness" })),
  roster: () => { throw new Error("test harness: no provider is reachable"); },
});

export function createHarness(): MainHarness {
  const home = mkdtempSync(join(tmpdir(), "council-harness-"));
  const policyHome = mkdtempSync(join(tmpdir(), "council-harness-pol-"));

  async function run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
    const envBefore = { ...process.env };
    const cwdBefore = process.cwd();
    const exitCodeBefore = process.exitCode;
    const sigBefore = Object.fromEntries((["SIGINT", "SIGTERM", "SIGHUP"] as const).map((s) => [s, new Set(process.listeners(s))]));
    let stdout = "", stderr = "";
    const to = (target: "out" | "err") => (s: string) => { if (target === "out") stdout += s; else stderr += s; };
    const out = to("out"), err = to("err");
    const spies: Array<{ mockRestore(): void }> = [];
    let restoreStdin: (() => void) | undefined;
    let code: number | undefined, exited: number | undefined, finalExit: unknown;
    try {
      // Every mutation sits inside the try, so a setup failure (say a missing cwd) is still undone below.
      spies.push(
        vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out(format(...a) + "\n"); }),
        vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err(format(...a) + "\n"); }),
        vi.spyOn(process.stdout, "write").mockImplementation(((s: string | Uint8Array, cb?: unknown) => {
          out(String(s)); if (typeof cb === "function") cb(); return true;
        }) as never),
        vi.spyOn(process.stderr, "write").mockImplementation(((s: string | Uint8Array, cb?: unknown) => {
          err(String(s)); if (typeof cb === "function") cb(); return true;
        }) as never),
        vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new ExitSentinel(code ?? 0); }) as never),
      );
      process.env.COUNCIL_HOME = home;
      process.env.PATH = opts.path ?? "/nonexistent";
      for (const [k, v] of Object.entries(opts.env ?? {})) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      restoreStdin = stubStdin(opts.stdin);
      process.chdir(opts.cwd ?? REPO_ROOT);
      const deps: RunDeps = {
        ...failClosed(), cwd: process.cwd(), out: (s) => out(s + "\n"), err: (s) => err(s + "\n"), policyHome, ...opts.deps,
      };
      const r = await main(argv, deps, opts.isTTY ?? false);
      code = r || undefined;
    } catch (e) {
      if (!(e instanceof ExitSentinel)) throw e;
      exited = e.code;
    } finally {
      finalExit = process.exitCode;
      for (const s of spies) s.mockRestore();
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        for (const l of process.listeners(sig)) if (!sigBefore[sig].has(l)) process.removeListener(sig, l as never);
      }
      process.chdir(cwdBefore);
      restoreStdin?.();
      for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k];
      Object.assign(process.env, envBefore);
      process.exitCode = exitCodeBefore;
    }
    return { code: code ?? exited ?? Number(finalExit ?? 0), stdout, stderr };
  }

  return { home, policyHome, run, cleanup() { rmSync(home, { recursive: true, force: true }); rmSync(policyHome, { recursive: true, force: true }); } };
}
