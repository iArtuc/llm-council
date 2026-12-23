// The only code that launches a CLI child process in the tests. Builds the environment from an
// allowlist, runs a watchdog on the child's process group, and logs every launch for the cap check.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inject } from "vitest";
import type { Writable } from "node:stream";
import { REPO_ROOT } from "./main-harness.js";

export const WATCHDOG_MS = 20_000;
const ALLOWED_ENV = ["PATH", "HOME", "COUNCIL_HOME", "COUNCIL_TEST_POLICY_HOME", "INIT_CWD", "PNPM_SCRIPT_SRC_DIR", "TMPDIR", "OLLAMA_HOST"];
const TSX_LOADER = pathToFileURL(resolve(REPO_ROOT, "node_modules/tsx/dist/loader.mjs")).href;

export const ENTRIES = {
  test: resolve(REPO_ROOT, "packages/cli/test/cli-entry.ts"),
  shipped: resolve(REPO_ROOT, "packages/cli/src/index.ts"),
  sigint: resolve(REPO_ROOT, "packages/cli/test/fixtures/sigint-entry.ts"),
} as const;

/** The package.json `council` script, pointed at the test entry so the account's policy store is never read. */
export function launcherScript(script: string): string {
  if (!script.includes("packages/cli/src/index.ts")) throw new Error("the council script no longer runs packages/cli/src/index.ts");
  return script.replace("packages/cli/src/index.ts", "packages/cli/test/cli-entry.ts");
}

export interface ChildOptions {
  /** An absolute .ts entry run with tsx, or `{ sh }`: a script for `/bin/sh -c`. */
  entry: string | { sh: string };
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** end at once (default), stay open, text then end, or drive it yourself. */
  stdin?: "end" | "open" | { text: string } | { feed(stdin: Writable, child: ChildProcess): void };
}

export interface ChildResult { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; secs: number; watchdogKill: boolean }

export interface ChildHandle {
  child: ChildProcess;
  result: Promise<ChildResult>;
  /** Resolves once `re` matches what the stream has produced so far (rejects when the child closes first). */
  waitFor(stream: "stdout" | "stderr", re: RegExp): Promise<void>;
  out(): { stdout: string; stderr: string };
}

/** The child's env, built from nothing. A closed port is the default OLLAMA_HOST so a child that reaches the
 *  readiness check is refused fast instead of talking to the owner's real daemon on 127.0.0.1:11434. */
export function childEnv(opts: Pick<ChildOptions, "env">): Record<string, string> {
  const env: Record<string, string> = { PATH: "/nonexistent", OLLAMA_HOST: "http://127.0.0.1:9" };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (!ALLOWED_ENV.includes(k)) throw new Error(`cli-child: env ${k} is not allowed (${ALLOWED_ENV.join(", ")})`);
    env[k] = v;
  }
  return env;
}

export function launch(opts: ChildOptions): ChildHandle {
  const env = childEnv(opts);
  // No child ever reads the account's ~/.council: an empty temp home unless the caller gives one.
  const tempHome = env.COUNCIL_HOME && env.HOME ? undefined : mkdtempSync(join(tmpdir(), "council-child-home-"));
  if (tempHome) { env.COUNCIL_HOME ??= tempHome; env.HOME ??= tempHome; }
  const [cmd, argv] = typeof opts.entry === "string"
    ? [process.execPath, ["--import", TSX_LOADER, opts.entry, ...(opts.args ?? [])]]
    : ["/bin/sh", ["-c", opts.entry.sh]];
  const start = Date.now();
  const child = spawn(cmd, argv, { cwd: opts.cwd ?? REPO_ROOT, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin!.on("error", () => {}); // EPIPE when the child exits before we finish writing
  let stdout = "", stderr = "", watchdogKill = false;
  const waiters: Array<() => void> = [];
  child.stdout!.setEncoding("utf8").on("data", (d: string) => { stdout += d; waiters.slice().forEach((w) => w()); });
  child.stderr!.setEncoding("utf8").on("data", (d: string) => { stderr += d; waiters.slice().forEach((w) => w()); });

  const watchdog = setTimeout(() => {
    watchdogKill = true;
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
  }, WATCHDOG_MS);

  const sin = opts.stdin ?? "end";
  if (sin === "end") child.stdin!.end();
  else if (typeof sin === "object" && "text" in sin) child.stdin!.end(sin.text);
  else if (typeof sin === "object") sin.feed(child.stdin!, child);

  const result = new Promise<ChildResult>((res, rej) => {
    child.once("error", (e) => { clearTimeout(watchdog); if (tempHome) rmSync(tempHome, { recursive: true, force: true }); rej(e); });
    child.once("close", (code, signal) => { // close, not exit: stdout and stderr are read to EOF
      clearTimeout(watchdog);
      child.stdin!.destroy();
      if (tempHome) rmSync(tempHome, { recursive: true, force: true });
      const end = Date.now();
      const line = { file: basename(typeof opts.entry === "string" ? opts.entry : "sh"), pid: child.pid, start, end, code, signal, watchdogKill };
      appendFileSync(inject("launchLog"), JSON.stringify(line) + "\n");
      res({ code, signal, stdout, stderr, secs: (end - start) / 1000, watchdogKill });
    });
  });

  const waitFor = (stream: "stdout" | "stderr", re: RegExp) => new Promise<void>((res, rej) => {
    const test = () => { if (re.test(stream === "stdout" ? stdout : stderr)) { done(); res(); } };
    const done = () => { const i = waiters.indexOf(test); if (i >= 0) waiters.splice(i, 1); };
    waiters.push(test);
    child.once("close", () => { done(); rej(new Error(`child closed before ${stream} matched ${re}`)); });
    test();
  });

  return { child, result, waitFor, out: () => ({ stdout, stderr }) };
}

export const runChild = (opts: ChildOptions): Promise<ChildResult> => launch(opts).result;
