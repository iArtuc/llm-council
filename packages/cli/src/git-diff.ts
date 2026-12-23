import { spawn, spawnSync } from "node:child_process";
// node:timers, not the globals: a test faking the clock must not fire git's own timers.
import * as timers from "node:timers";
import { lstatSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { FileCaptureError, isOverSize, readContained, readContainedAsync, type ContainedRead } from "./file-capture.js";
import { join } from "node:path";
import { parseUnifiedDiff, patchFiles } from "@council/engine";
import type { DiffFile, GitDiffSource, PathState } from "@council/engine";

/** The CLI's only git I/O site: args arrays, no shell. */
const MAX_BUFFER = 8 * 1024 * 1024;

export class GitDiffError extends Error {}
/** The workspace could not be resolved reliably (see strictWorkspaceOf). */
export class WorkspaceError extends Error {}

export interface DiffSelection {
  selector: "worktree" | "staged" | "base";
  base?: string;
  paths: string[];
  /** Also review the named untracked `paths` as in-memory new-file additions (worktree selector only; nothing is staged). */
  includeUntracked?: boolean;
}
export interface FileStat { path: string; from?: string; adds: number; dels: number; binary: boolean; patchChars: number }
export interface DiffCapture {
  artifact: string;
  /** Where Git's patch starts in `artifact` (it is always the tail). */
  patchStart: number;
  header: string;
  source: GitDiffSource;
  files: FileStat[];
  /** git's output exceeded the buffer: the patch is not held, file sizes are line counts. */
  overflow: boolean;
  chars: number;
  /** Opted-in capture only: each named untracked file added to the patch, with its byte size (also when over-size, then no body is held). */
  additions?: Array<{ path: string; bytes: number }>;
  /** Opted-in capture only: the named tracked paths, whose per-file sizes are unknown when the capture overflows (no numstat). */
  trackedPaths?: string[];
}

interface GitResult { status: number | null; stdout: string; stderr: string; overflow: boolean }

/** Workspace resolution and --diff capture: git's own env vars (GIT_DIR, GIT_WORK_TREE, ...) are dropped so they can't point git at another
 *  repository, and LC_ALL=C keeps git's diagnostics in English for NOT_A_REPO. */
function strictEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LC_ALL: "C" };
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") && k !== "LC_ALL") env[k] = v;
  return env;
}

/** Read-only and offline for every capture: no optional locks (index refresh) and no lazy fetch from a promisor remote (git >= 2.44; an env var, since the global flag is rejected by older Git). */
const RO_ENV: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
const NO_REFRESH = ["-c", "diff.autoRefreshIndex=false"];

function envOf(strict: boolean, extraEnv: NodeJS.ProcessEnv): { env?: NodeJS.ProcessEnv } {
  if (strict) return { env: { ...strictEnv(), ...extraEnv } };
  return Object.keys(extraEnv).length ? { env: { ...process.env, ...extraEnv } } : {};
}

const CTRL = /[\u0000-\u001f\u007f]/;
/** The `--include-untracked` path list: 1..32 unique, literal, root-relative paths, a leading `./` stripped. Returns the normalised list. */
export function validateIncludedPaths(paths: string[]): string[] {
  if (paths.length < 1 || paths.length > 32) throw new GitDiffError(`--include-untracked needs 1 to 32 paths (got ${paths.length})`);
  const out = paths.map((raw) => {
    let p = raw;
    while (p.startsWith("./")) p = p.slice(2);
    const bad = (why: string): never => { throw new GitDiffError(`invalid path ${JSON.stringify(raw)}: ${why}`); };
    if (p === "" || p === ".") bad("name a file, not the whole tree");
    if (CTRL.test(p)) bad("control characters");
    if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) bad("must be relative to the repository root");
    const parts = p.split(/[\\/]/);
    if (parts.includes("..")) bad("no .. components");
    if (parts.some((c) => c.toLowerCase() === ".git")) bad("no .git components");
    return p;
  });
  const dup = out.find((p, i) => out.indexOf(p) !== i);
  if (dup !== undefined) throw new GitDiffError(`duplicate path ${JSON.stringify(dup)}`);
  return out;
}

/** Async twin of git() for the MCP server: same env and buffer cap, never blocks the event loop, killed by `signal`. Rejects with an AbortError when aborted.
 *  git runs in its own process group: an abort SIGKILLs the group (helpers git started, e.g. hooks or fsmonitor, too) and settles once git
 *  has exited, at most RELEASE_MS later even if a helper that left the group still holds the pipes. A probe's timeout SIGKILLs git alone. */
function gitAsync(args: string[], cwd: string, strict: boolean, signal?: AbortSignal, probe?: { timeoutMs: number }, extraEnv: NodeJS.ProcessEnv = {}): Promise<GitResult> {
  return new Promise((res, rej) => {
    const aborted = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError", cause: signal?.reason });
    if (signal?.aborted) return rej(aborted());
    // spawn, not execFile: execFile drops `detached`.
    const child = spawn("git", args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], ...envOf(strict, extraEnv) });
    const out: Buffer[] = [], errOut: Buffer[] = [];
    let overflow = false, timedOut = false, release: NodeJS.Timeout | undefined;
    const collect = (into: Buffer[]) => {
      let size = 0;
      return (b: Buffer) => {
        if (overflow) return;
        const room = MAX_BUFFER - size;
        size += b.length;
        into.push(b.length > room ? b.subarray(0, room) : b);
        if (size > MAX_BUFFER) { overflow = true; child.kill(); } // as execFile's per-stream maxBuffer: SIGTERM git, keep what fit
      };
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(errOut));
    const timer = probe ? timers.setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, probe.timeoutMs) : undefined;
    const done = () => { timers.clearTimeout(timer); timers.clearTimeout(release); signal?.removeEventListener("abort", onAbort); };
    child.once("error", (e) => { done(); rej(signal?.aborted ? aborted() : new GitDiffError(`cannot run git: ${e.message}`)); });
    child.once("close", (code, sig) => {
      done();
      const stdout = Buffer.concat(out).toString("utf8"), stderr = Buffer.concat(errOut).toString("utf8");
      if (signal?.aborted) return rej(aborted());
      if (timedOut) return rej(new ProbeTimeout());
      if (overflow) return res({ status: null, stdout, stderr, overflow: true });
      if (code !== null) return res({ status: code, stdout, stderr, overflow: false });
      rej(new GitDiffError(`cannot run git: git was killed by ${sig}`));
    });
    const onAbort = () => {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      const free = () => { release = timers.setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, RELEASE_MS); };
      if (child.exitCode !== null || child.signalCode !== null) free(); else child.once("exit", free);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class ProbeTimeout extends Error {}
/** How long an aborted git's pipes may stay open after git itself exited. */
const RELEASE_MS = 200;

function git(args: string[], cwd: string, strict = false, extraEnv: NodeJS.ProcessEnv = {}): GitResult {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: MAX_BUFFER, ...envOf(strict, extraEnv) });
  const overflow = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS";
  if (r.error && !overflow) throw new GitDiffError(`cannot run git: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", overflow };
}

// Only git's line terminator: a path may legitimately end in whitespace.
const stripEol = (s: string) => s.replace(/\r?\n$/, "");
const firstLine = (s: string) => s.split("\n").find((l) => l.trim()) ?? "";
const specs = (paths: string[]) => (paths.length ? ["--", ...paths.map((p) => `:(literal)${p}`)] : []);

function toplevel(cwd: string, strict = false, extraEnv: NodeJS.ProcessEnv = {}): string {
  const r = git(["rev-parse", "--show-toplevel"], cwd, strict, extraEnv);
  if (r.status !== 0) throw new GitDiffError("not a git repository: run --diff inside a git checkout");
  return stripEol(r.stdout);
}

/** The workspace a run belongs to: the git top-level of `cwd`, else `cwd` itself (real paths, so /var and /private/var agree). */
export function workspaceOf(cwd: string): string {
  try {
    const r = git(["rev-parse", "--show-toplevel"], cwd);
    const top = stripEol(r.stdout);
    if (r.status === 0 && top) return realpathSync(top);
  } catch (e) {
    if (!(e instanceof GitDiffError)) throw e; // git can't run: fall back to cwd
  }
  return realpathSync(cwd);
}

/** git's repository-discovery miss only (also the variant that stops at a filesystem boundary). Any other
 *  "not a git repository" (e.g. a linked worktree whose admin dir is gone) is a broken repo, not "outside git". */
const NOT_A_REPO = /^fatal: not a git repository \(or any (of the parent directories|parent up to mount point [^\n]*)\)/m;

/** Runs a strict `git rev-parse <arg>` in `cwd`: its stdout, or null when `cwd` is outside any repo. Throws otherwise. */
function strictRevParse(cwd: string, arg: string, timeoutMs?: number): string | null {
  const r = spawnSync("git", ["rev-parse", arg], { cwd, encoding: "utf8", env: strictEnv(), ...(timeoutMs !== undefined ? { timeout: timeoutMs, killSignal: "SIGKILL" as const } : {}) });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new WorkspaceError(timedOut(arg, timeoutMs));
  if (r.error) throw new WorkspaceError(`cannot run git: ${r.error.message}`);
  const stderr = r.stderr ?? "";
  if (r.status === 0 && r.stdout.trim()) return stripEol(r.stdout);
  if (r.status === 128 && NOT_A_REPO.test(stderr)) return null;
  throw new WorkspaceError(firstLine(stderr) || `git exited with ${r.status ?? r.signal}`);
}

const timedOut = (arg: string, ms?: number) => `git rev-parse ${arg} timed out after ${ms}ms`;

export const PROBE_TIMEOUT_MS = 5000;
export interface ProbeOptions { signal?: AbortSignal; timeoutMs?: number }

/** strictRevParse for the MCP server: async, SIGKILLed on timeout or abort. A timeout is a WorkspaceError; an abort rejects with the AbortError. */
async function strictRevParseAsync(cwd: string, arg: string, opts: ProbeOptions): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  let r: GitResult;
  try {
    r = await gitAsync(["rev-parse", arg], cwd, true, opts.signal, { timeoutMs });
  } catch (e) {
    if (e instanceof ProbeTimeout) throw new WorkspaceError(timedOut(arg, timeoutMs));
    if (e instanceof GitDiffError) throw new WorkspaceError(e.message);
    throw e;
  }
  if (r.status === 0 && r.stdout.trim()) return stripEol(r.stdout);
  if (r.status === 128 && NOT_A_REPO.test(r.stderr)) return null;
  throw new WorkspaceError(firstLine(r.stderr) || `git exited with ${r.status}`);
}

/** The real top-level of `cwd`, or null on git's discovery miss: unlike strictWorkspaceOf there is no cwd fallback,
 *  so a bound worktree that lost its .git is never mistaken for its own root. */
export async function strictWorkspaceOfAsync(cwd: string, opts: ProbeOptions = {}): Promise<string | null> {
  const top = await strictRevParseAsync(cwd, "--show-toplevel", opts);
  if (top === null) return null;
  try {
    return await realpath(top);
  } catch (e) {
    throw new WorkspaceError((e as Error).message);
  }
}

export async function isInsideGitWorktreeAsync(dir: string, opts: ProbeOptions = {}): Promise<boolean> {
  return (await strictRevParseAsync(dir, "--is-inside-work-tree", opts)) === "true";
}

/** Like workspaceOf, but never guesses: git's own env is stripped, and only git's repository-discovery miss
 *  falls back to cwd. A missing git or any other failure throws, since it could hide a policy. */
export function strictWorkspaceOf(cwd: string, timeoutMs?: number): string {
  const top = strictRevParse(cwd, "--show-toplevel", timeoutMs);
  try {
    return realpathSync(top ?? cwd);
  } catch (e) {
    throw new WorkspaceError((e as Error).message);
  }
}

/** True when `dir` lies inside a git work tree (the policy store must not). Throws WorkspaceError when git can't say. */
export function isInsideGitWorktree(dir: string, timeoutMs?: number): boolean {
  return strictRevParse(dir, "--is-inside-work-tree", timeoutMs) === "true";
}

export function isCommitRef(token: string, cwd: string = process.cwd(), strict = false): boolean {
  if (token.startsWith("-")) return false;
  return git(["rev-parse", "--verify", "--quiet", `${token}^{commit}`], cwd, strict).status === 0;
}

/** Decide whether a `--diff <token>` is a base ref or the first word of the question put back at `index`. */
export function resolveDiffCandidate(
  cand: { token: string; index: number }, questionParts: string[], selector: "worktree" | "staged" | "base" | undefined, cwd?: string,
  base?: string, // an explicit --base, kept when the token is a question word
  strict = false,
): { selector: typeof selector; base?: string; parts: string[] } {
  if (selector !== "base" && isCommitRef(cand.token, cwd, strict)) {
    if (selector === "staged") throw new GitDiffError("--staged and --base cannot be used together");
    return { selector: "base", base: cand.token, parts: questionParts };
  }
  const parts = [...questionParts];
  parts.splice(cand.index, 0, cand.token);
  return { selector, base, parts };
}

/** isCommitRef for the review path: async, strict env, killed (and reaped) by `signal`; an abort rejects with the AbortError. */
export async function isCommitRefAsync(token: string, cwd: string, signal?: AbortSignal): Promise<boolean> {
  if (token.startsWith("-")) return false;
  return (await gitAsync(["rev-parse", "--verify", "--quiet", `${token}^{commit}`], cwd, true, signal)).status === 0;
}

/** resolveDiffCandidate with the signal-aware, strict probe. */
export async function resolveDiffCandidateAsync(
  cand: { token: string; index: number }, questionParts: string[], selector: "worktree" | "staged" | "base" | undefined, cwd: string,
  base: string | undefined, signal?: AbortSignal,
): Promise<{ selector: typeof selector; base?: string; parts: string[] }> {
  if (selector !== "base" && (await isCommitRefAsync(cand.token, cwd, signal))) {
    if (selector === "staged") throw new GitDiffError("--staged and --base cannot be used together");
    return { selector: "base", base: cand.token, parts: questionParts };
  }
  const parts = [...questionParts];
  parts.splice(cand.index, 0, cand.token);
  return { selector, base, parts };
}

const MAX_LISTED = 20;
const listNames = (names: string[]) =>
  names.slice(0, MAX_LISTED).join(", ") + (names.length > MAX_LISTED ? `, and ${names.length - MAX_LISTED} more` : "");

export interface CaptureOptions {
  /** Also disable textconv drivers (external diff is always off) and drop inherited GIT_* vars (every CLI --diff run). */
  strict?: boolean;
  /** The workspace whose policy was checked; a capture from any other top-level is refused. */
  workspace?: string;
}

export function hasUncommittedChanges(cwd: string = process.cwd(), paths: string[] = [], opts: CaptureOptions = {}): boolean {
  return git([...NO_REFRESH, "diff", "--quiet", ...(opts.strict ? ["--no-textconv"] : []), "HEAD", ...specs(paths)], toplevel(cwd, opts.strict), opts.strict, RO_ENV).status === 1;
}

/** hasUncommittedChanges for the review path: async and abortable. `cwd` must be the work tree's top level (the checked workspace), so the literal paths are root-relative. */
export async function hasUncommittedChangesAsync(cwd: string, paths: string[] = [], opts: CaptureOptions & { signal?: AbortSignal } = {}): Promise<boolean> {
  const r = await gitAsync([...NO_REFRESH, "diff", "--quiet", ...(opts.strict ? ["--no-textconv"] : []), "HEAD", ...specs(paths)], cwd, !!opts.strict, opts.signal, undefined, RO_ENV);
  return r.status === 1;
}

/** One step of a capture: the generator below yields these, a sync or an async driver runs them. */
interface GitCall {
  args: string[]; cwd: string;
  /** Not a git call: resolve `cwd` to its real path (stdout of the reply). */
  realpath?: boolean;
  /** Not a git call: read this `cwd`-relative file through the contained reader (`read` of the reply). */
  read?: string;
}
interface Reply extends GitResult { read?: ContainedRead }

const reply = (extra: Partial<Reply> = {}): Reply => ({ status: 0, stdout: "", stderr: "", overflow: false, ...extra });
/** A refused read is a failed reply (the message names the file); an abort propagates. */
const refusal = (e: unknown): Reply => {
  if (e instanceof FileCaptureError) return reply({ status: 1, stderr: e.message.replace(/^--file /, "") });
  throw e;
};

export function captureDiff(sel: DiffSelection, cwd: string = process.cwd(), opts: CaptureOptions = {}): DiffCapture {
  const steps = captureSteps(sel, cwd, opts);
  let r = steps.next();
  while (!r.done) {
    const c = r.value;
    let rep: Reply;
    if (c.realpath) rep = reply({ stdout: realpathSync(c.cwd) });
    else if (c.read !== undefined) { try { rep = reply({ read: readContained(c.read, c.cwd, c.cwd) }); } catch (e) { rep = refusal(e); } }
    else rep = git(c.args, c.cwd, !!opts.strict, RO_ENV);
    r = steps.next(rep);
  }
  return r.value;
}

/** captureDiff without blocking the event loop (the MCP server): same git calls; `signal` kills the running git and rejects with an AbortError. */
export async function captureDiffAsync(sel: DiffSelection, cwd: string, opts: CaptureOptions & { signal?: AbortSignal } = {}): Promise<DiffCapture> {
  const steps = captureSteps(sel, cwd, opts);
  let r = steps.next();
  while (!r.done) {
    const c = r.value;
    let rep: Reply;
    if (c.realpath) rep = reply({ stdout: await realpath(c.cwd) });
    else if (c.read !== undefined) { try { rep = reply({ read: await readContainedAsync(c.read, c.cwd, c.cwd, { signal: opts.signal }) }); } catch (e) { rep = refusal(e); } }
    else rep = await gitAsync(c.args, c.cwd, !!opts.strict, opts.signal, undefined, RO_ENV);
    r = steps.next(rep);
  }
  return r.value;
}

const HINT_INCLUDE = "add --include-untracked to review them";

function* captureSteps(sel: DiffSelection, cwd: string, opts: CaptureOptions): Generator<GitCall, DiffCapture, Reply> {
  const top: Reply = yield { args: ["rev-parse", "--show-toplevel"], cwd };
  if (top.status !== 0) throw new GitDiffError("not a git repository: run --diff inside a git checkout");
  const root = stripEol(top.stdout);
  const call = function* (args: string[]): Generator<GitCall, Reply, Reply> { return yield { args, cwd: root }; };
  if (opts.workspace !== undefined && (yield { args: [], cwd: root, realpath: true }).stdout !== opts.workspace) {
    throw new GitDiffError(`diff would come from ${root}, not the policy-checked workspace ${opts.workspace}`);
  }
  if (sel.includeUntracked && sel.selector !== "worktree") throw new GitDiffError("--include-untracked needs the worktree diff, not --staged or a base ref");
  const paths = sel.includeUntracked ? validateIncludedPaths(sel.paths) : sel.paths;
  const head = yield* call(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.status !== 0) throw new GitDiffError("this repository has no commits yet");
  const headSha = head.stdout.trim();
  let baseSha = headSha;
  // Pinned SHAs, so the patch and the recorded shas describe one comparison.
  let range: string[] = [headSha];
  if (sel.selector === "staged") range = ["--cached", headSha];
  if (sel.selector === "base") {
    const ref = sel.base ?? "";
    const v = ref.startsWith("-")
      ? reply({ status: 1, stderr: "invalid ref name" })
      : yield* call(["rev-parse", "--verify", `${ref}^{commit}`]);
    if (v.status !== 0) throw new GitDiffError(`unknown ref '${ref}': ${firstLine(v.stderr)}`);
    const mb = yield* call(["merge-base", v.stdout.trim(), headSha]);
    if (mb.status !== 0) throw new GitDiffError(`unknown ref '${ref}': ${firstLine(mb.stderr) || "no merge base with HEAD"}`);
    baseSha = mb.stdout.trim();
    range = [baseSha, headSha];
  }

  // Opted in: classify every named path (strict NUL-delimited queries pinned to HEAD); the tracked ones go through the diff, the untracked ones are read.
  let tracked = paths;
  let added: string[] = [];
  if (sel.includeUntracked) {
    const query = function* (args: string[], what: string): Generator<GitCall, string[], Reply> {
      const r = yield* call(args);
      if (r.status !== 0 || r.overflow) throw new GitDiffError(`git ${what} failed: ${firstLine(r.stderr) || "output too large"}`);
      return r.stdout.split("\0").filter(Boolean);
    };
    const entry = /^(\d+) (?:\w+ )?\S+ ?\d?\t([\s\S]*)$/; // `mode sha stage\tpath` (ls-files --stage) or `mode type sha\tpath` (ls-tree)
    const modes = (rows: string[]) => new Map(rows.map((r) => entry.exec(r)).filter((m): m is RegExpExecArray => !!m).map((m) => [m[2], m[1]] as const));
    const inIndex = modes(yield* query(["ls-files", "-z", "--cached", "--stage", ...specs(paths)], "ls-files"));
    const inHead = modes(yield* query(["ls-tree", "-z", headSha, ...specs(paths)], "ls-tree"));
    const untrackedSet = new Set(yield* query(["ls-files", "-z", "--others", "--exclude-standard", ...specs(paths)], "ls-files"));
    const ignoredSet = new Set(yield* query(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", ...specs(paths)], "ls-files"));
    tracked = []; added = [];
    for (const p of paths) {
      const refuse = (why: string): never => { throw new GitDiffError(`--include-untracked ${JSON.stringify(p)}: ${why}`); };
      const modeIn = inIndex.get(p), modeHead = inHead.get(p);
      // Entries under p/ mean p is now a directory: as a pathspec it would scope descendants nobody named.
      const under = [inIndex.keys(), untrackedSet, ignoredSet].some((s) => [...s].some((k) => k.startsWith(`${p}/`)));
      if (under || modeHead === "040000" || modeHead === "160000" || modeIn === "160000") refuse("a directory or submodule; name a file");
      if (modeIn !== undefined) { tracked.push(p); continue; }
      if (ignoredSet.has(p)) refuse("ignored by git; use --context-file for reference material");
      if (modeHead !== undefined) {
        if (untrackedSet.has(p)) refuse("exists in HEAD (a staged deletion recreated as a new file)");
        tracked.push(p); continue; // deleted in the worktree: the diff shows the deletion
      }
      if (untrackedSet.has(p)) { added.push(p); continue; }
      refuse("not a tracked or untracked file (missing, a directory, or inside a nested repository)");
    }
  }
  
  const untracked = sel.selector === "worktree" && !sel.includeUntracked
    ? (yield* call(["ls-files", "--others", "--exclude-standard", "--directory", "--no-empty-directory", "-z", ...specs(paths)]))
      .stdout.split("\0").filter(Boolean)
    : [];
  // Fixed a/ b/ prefixes and unquoted UTF-8 names whatever the user's git config (the findings parser relies on them).
  const common = ["-c", "core.quotePath=false", ...NO_REFRESH, "diff", "--no-color", "--no-ext-diff", ...(opts.strict ? ["--no-textconv"] : []), "--submodule=short", "-M", "--src-prefix=a/", "--dst-prefix=b/"];
  // Never specs([]): an empty list would mean the whole tree.
  const skipDiff = sel.includeUntracked && tracked.length === 0;
  const patchRes = skipDiff ? reply() : yield* call([...common, ...range, ...specs(tracked)]);
  if (patchRes.status !== 0 && !patchRes.overflow) throw new GitDiffError(`git diff failed: ${firstLine(patchRes.stderr)}`);
  let overflow = patchRes.overflow;
  let patch = overflow ? "" : patchRes.stdout;

  const rendered: string[] = [];
  const additions: Array<{ path: string; bytes: number }> = [];
  for (const p of added) {
    const rd = yield { args: [], cwd: root, read: p };
    if (rd.status !== 0) throw new GitDiffError(`--include-untracked ${rd.stderr}`);
    const r = rd.read!;
    if (isOverSize(r)) { additions.push({ path: p, bytes: r.bytes }); overflow = true; continue; }
    additions.push({ path: p, bytes: r.buf.length });
    rendered.push(renderAddition(p, r.text, r.executable));
  }
  if (overflow) patch = "";
  else patch += rendered.join("");

  if (!overflow && patch === "") {
    const hint = paths.length && untracked.length ? ` (${HINT_INCLUDE})` : "";
    throw new GitDiffError(`no changes to review${untracked.length ? ` (untracked files are not included: ${listNames(untracked)})` : ""}${hint}`);
  }
  let stats: FileStat[] = [];
  let binary: string[];
  if (overflow) {
    // The patch isn't held: numstat is only the oversize diagnostic (best effort, line counts), never run for an opted-in capture.
    if (!sel.includeUntracked) {
      const num = yield* call([...common, "--numstat", "-z", ...range, ...specs(paths)]);
      if (num.status === 0 && !num.overflow) stats = parseNumstat(num.stdout).map((f) => ({ ...f, patchChars: f.adds + f.dels }));
    }
    binary = stats.filter((f) => f.binary).map((f) => f.path);
  } else {
    const entries = patchFiles(patch);
    stats = entries.map((e) => ({ path: e.path, ...(e.oldPath !== undefined ? { from: e.oldPath } : {}), adds: e.adds, dels: e.dels, binary: !e.nonBinary, patchChars: e.chars }));
    binary = entries.filter((e) => e.binary).map((e) => e.path);
  }

  const omitted = { untracked, binary };
  const adds = stats.reduce((n, f) => n + f.adds, 0);
  const dels = stats.reduce((n, f) => n + f.dels, 0);
  const label = sel.selector === "base" ? `base ${sel.base}` : sel.selector;
  const header = `Git diff (${label}, ${baseSha.slice(0, 7)}..${headSha.slice(0, 7)}, ${stats.length} files, +${adds}/-${dels})`;
  const om = [
    ...(omitted.untracked.length ? [`untracked ${listNames(omitted.untracked)}`] : []),
    ...(omitted.binary.length ? [`binary ${omitted.binary.join(", ")}`] : []),
  ];
  const artifact = [
    header,
    ...(paths.length ? [`Paths: ${paths.join(", ")}`] : []),
    ...(om.length ? [`Omitted: ${om.join("; ")}`] : []),
    "",
    patch,
  ].join("\n");
  return {
    artifact, patchStart: artifact.length - patch.length, header, files: stats, overflow,
    chars: overflow ? MAX_BUFFER : artifact.length,
    ...(sel.includeUntracked ? { additions, trackedPaths: tracked } : {}),
    source: {
      kind: "git-diff", selector: sel.selector, ...(sel.selector === "base" ? { base: sel.base } : {}),
      baseSha, headSha, paths, omitted, patchRange: { start: artifact.length - patch.length, end: artifact.length },
      ...(sel.includeUntracked ? { includeUntracked: true as const, untrackedAdded: added } : {}),
    },
  };
}

/** `--numstat -z`: `a\td\tpath\0`, or for a rename `a\td\t\0old\0new\0`. */
function parseNumstat(out: string): FileStat[] {
  const tok = out.split("\0");
  const stats: FileStat[] = [];
  for (let i = 0; i < tok.length; i++) {
    if (!tok[i]) continue;
    const [a, d, ...p] = tok[i].split("\t");
    const binary = a === "-" && d === "-";
    const f: FileStat = { path: p.join("\t"), adds: binary ? 0 : Number(a), dels: binary ? 0 : Number(d), binary, patchChars: 0 };
    if (!f.path) { f.from = tok[++i]; f.path = tok[++i]; }
    stats.push(f);
  }
  return stats;
}

const C_ESC: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\x0b": "\\v", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" };
/** Git's C-quoting with core.quotePath=false: only `"`, `\` and control characters are escaped; UTF-8 stays raw. */
function gitName(name: string): string {
  if (!/["\\\u0000-\u001f\u007f]/.test(name)) return name;
  return `"${name.replace(/["\\\u0000-\u001f\u007f]/g, (c) => C_ESC[c] ?? `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;
}

/** The new-file section Git itself prints for `path`, byte for byte except that it has no `index` line (no object is hashed). */
export function renderAddition(path: string, text: string, executable = false): string {
  const head = `diff --git ${gitName(`a/${path}`)} ${gitName(`b/${path}`)}\nnew file mode ${executable ? "100755" : "100644"}\n`;
  if (text === "") return head;
  const lines = text.split("\n");
  const noEol = lines[lines.length - 1] !== "";
  if (!noEol) lines.pop();
  const to = gitName(`b/${path}`);
  return head + [
    "--- /dev/null", `+++ ${to}${to.includes(" ") ? "\t" : ""}`, `@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@`,
    ...lines.map((l) => `+${l}`), ...(noEol ? ["\\ No newline at end of file"] : []),
  ].join("\n") + "\n";
}

export function formatPreview(c: DiffCapture, cap: number): string {
  const { untracked, binary } = c.source.omitted;
  return [
    c.header,
    ...c.files.map((f) => {
      const name = f.from ? `${f.from} => ${f.path}` : f.path;
      return f.binary ? `${name} binary` : `${name} +${f.adds} -${f.dels}`;
    }),
    ...(c.additions ?? []).map((a) => `added ${a.path} ${a.bytes} bytes`),
    ...(untracked.length ? [`omitted untracked: ${listNames(untracked)}${c.source.paths.length ? ` (${HINT_INCLUDE})` : ""}`] : []),
    ...(binary.length ? [`omitted binary: ${binary.join(", ")}`] : []),
    c.overflow ? `size: over ${c.additions ? "limit" : "8 MiB"} / ${cap}` : `size: ${c.chars} / ${cap}`,
  ].join("\n");
}

export function formatOversize(c: DiffCapture, cap: number, hint = "scope it with --path <file>"): string {
  if (c.additions && c.overflow) {
    // Opted-in overflow: no numstat, so each addition's own byte size and `unknown` for the tracked files.
    const total = c.additions.reduce((n, a) => n + a.bytes, 0);
    return [
      `diff is over the limit (${cap}; additions total ${total} bytes, tracked changes unknown)`,
      ...c.additions.map((a) => `${a.path} ${a.bytes} bytes`),
      ...(c.trackedPaths ?? []).map((p) => `${p} unknown`),
      hint,
    ].join("\n");
  }
  const size = c.overflow ? "over 8 MiB" : `${c.chars} chars`;
  const unit = c.overflow ? "changed lines" : "chars";
  const top = [...c.files].sort((a, b) => b.patchChars - a.patchChars).slice(0, 10);
  return [
    `diff is ${size}; limit is ${cap}`,
    ...top.map((f) => `${f.path} ${f.patchChars} ${unit}`),
    hint,
  ].join("\n");
}

export interface RecheckCapture {
  headSha: string | null;
  patch: string;
  /** The patch's sections, parsed once (manifest additions included). */
  files: DiffFile[];
  /** One state per selected (destination) path. */
  states: Record<string, PathState>;
}

type RecheckSel = { baseSha: string; paths: string[]; renames: string[]; untrackedAdded?: string[] };

/** Current evidence for a recheck: one read-only diff from the parent's pinned base to the worktree
 *  (committed, staged and unstaged changes alike), limited to the literal selected paths (plus rename sources).
 *  Selected paths named in `untrackedAdded` (the parent's in-memory additions) are left out of that diff: they are
 *  always read from the root and rendered against the absent baseline, so a committed addition never shows twice. */
export function captureRecheck(sel: RecheckSel, cwd: string, workspace: string): RecheckCapture {
  const steps = recheckSteps(sel, cwd, workspace);
  let r = steps.next();
  while (!r.done) {
    const c = r.value;
    let rep: Reply;
    if (c.realpath) rep = reply({ stdout: realpathSync(c.cwd) });
    else if (c.read !== undefined) { try { rep = reply({ read: readContained(c.read, c.cwd, c.cwd) }); } catch (e) { rep = refusal(e); } }
    else rep = git(c.args, c.cwd, true, RO_ENV);
    r = steps.next(rep);
  }
  return r.value;
}

/** captureRecheck without blocking the event loop (the MCP server): same git calls; `signal` kills the running git and rejects with an AbortError. */
export async function captureRecheckAsync(sel: RecheckSel, cwd: string, workspace: string, signal?: AbortSignal): Promise<RecheckCapture> {
  const steps = recheckSteps(sel, cwd, workspace);
  let r = steps.next();
  while (!r.done) {
    const c = r.value;
    let rep: Reply;
    if (c.realpath) rep = reply({ stdout: await realpath(c.cwd) });
    else if (c.read !== undefined) { try { rep = reply({ read: await readContainedAsync(c.read, c.cwd, c.cwd, { signal }) }); } catch (e) { rep = refusal(e); } }
    else rep = await gitAsync(c.args, c.cwd, true, signal, undefined, RO_ENV);
    r = steps.next(rep);
  }
  return r.value;
}

function* recheckSteps(sel: RecheckSel, cwd: string, workspace: string): Generator<GitCall, RecheckCapture, Reply> {
  // Read-only and offline: no lazy fetch from a promisor remote (git >= 2.44), no optional locks (index refresh).
  const top: Reply = yield { args: ["rev-parse", "--show-toplevel"], cwd };
  if (top.status !== 0) throw new GitDiffError("not a git repository: run --diff inside a git checkout");
  const root = stripEol(top.stdout);
  const call = function* (args: string[]): Generator<GitCall, Reply, Reply> { return yield { args, cwd: root }; };
  if ((yield { args: [], cwd: root, realpath: true }).stdout !== workspace) throw new GitDiffError(`recheck would read ${root}, not the checked workspace ${workspace}`);
  const gone = () => new GitDiffError(`saved base commit ${sel.baseSha.slice(0, 7)} is not available in this repository`);
  if (!/^[0-9a-f]{40,64}$/.test(sel.baseSha)) throw gone();
  if ((yield* call(["cat-file", "-e", `${sel.baseSha}^{commit}`])).status !== 0) throw gone();
  const head = yield* call(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const headSha = head.status === 0 ? head.stdout.trim() : null;
  const manifest = sel.paths.filter((p) => sel.untrackedAdded?.includes(p));
  const gitPaths = sel.paths.filter((p) => !manifest.includes(p));
  const states: Record<string, PathState> = Object.create(null); // a path like `__proto__` must stay an own key
  let patch = "";
  let chunks: string[] = [];
  const names = [...gitPaths, ...sel.renames];
  if (names.length) { // never specs([]): an empty list would mean the whole tree
    const res = yield* call(
      ["-c", "core.quotePath=false", ...NO_REFRESH, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "-M", "--src-prefix=a/", "--dst-prefix=b/", sel.baseSha, ...specs(names)],
    );
    if (res.overflow) throw new GitDiffError("the current patch is too large to recheck");
    if (res.status !== 0) throw new GitDiffError(`git diff failed: ${firstLine(res.stderr)}`);
    patch = res.stdout;
  }
  if (manifest.length) {
    const ign = yield* call(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", ...specs(manifest)]);
    if (ign.status !== 0 || ign.overflow) throw new GitDiffError(`git ls-files failed: ${firstLine(ign.stderr) || "output too large"}`);
    const ignored = new Set(ign.stdout.split("\0").filter(Boolean));
    for (const p of manifest) {
      if (!existsAt(root, p)) { states[p] = "removed"; continue; }
      if (ignored.has(p)) { states[p] = "ignored"; continue; }
      const rd: Reply = yield { args: [], cwd: root, read: p };
      if (rd.status !== 0 || !rd.read) {
        const msg = rd.stderr;
        const io = /cannot read \((\w+)\)/.exec(msg);
        // An I/O failure is not a verdict on the content: the capture is unverifiable, so no recheck at all.
        if (io && io[1] !== "ENOENT" && io[1] !== "ENOTDIR") throw new GitDiffError(`cannot verify ${JSON.stringify(p)}: --file ${msg}`);
        states[p] = io ? "removed" : /binary|UTF-8/.test(msg) ? "binary" : "unsafe";
        continue;
      }
      const r = rd.read;
      if (isOverSize(r)) throw new GitDiffError(`${JSON.stringify(p)} is ${r.bytes} bytes, too large to recheck`);
      if (r.text === "") { states[p] = "empty"; continue; }
      states[p] = "ok";
      patch += renderAddition(p, r.text, r.executable);
    }
  }
  let untracked = new Set<string>();
  if (gitPaths.length) {
    const ls = yield* call(["ls-files", "--others", "--exclude-standard", "-z", ...specs(gitPaths)]);
    if (ls.status !== 0 || ls.overflow) throw new GitDiffError(`git ls-files failed: ${firstLine(ls.stderr) || "output too large"}`);
    untracked = new Set(ls.stdout.split("\0").filter(Boolean));
  }
  // Split at LF only, as Git writes lines (and as patchFiles does): a multiline `^` also breaks at CR and U+2028.
  chunks = patch.split(/(?<=\n)(?=diff --git )/).filter((c) => c.startsWith("diff --git "));
  // Each section parsed once, indexed by its decoded destination: git quotes names with a tab, backslash or quote even with core.quotePath=false.
  const byPath = new Map<string, Array<{ c: string; files: DiffFile[] }>>();
  for (const c of chunks) {
    const files = parseUnifiedDiff(c);
    const dest = files[0]?.path;
    if (dest !== undefined) byPath.set(dest, [...(byPath.get(dest) ?? []), { c, files }]);
  }
  for (const p of gitPaths) {
    const sections = byPath.get(p) ?? [];
    const mine = sections.map((x) => x.c.split("\n@@")[0]); // headers only: a changed line can look like any of them
    const exists = existsAt(root, p);
    // An absent path wins over any patch: sparse checkout can still diff base to index for it.
    states[p] =
      untracked.has(p) ? "untracked"
      : !exists ? "removed"
      : !mine.length ? "reverted"
      : mine.some((c) => /(^| )(120000|160000)$/m.test(c)) ? "non-regular"
      : mine.some((c) => /^Binary files |^GIT binary patch/m.test(c)) ? "binary"
      : mine.every((c) => /^\+\+\+ \/dev\/null$/m.test(c) || /^deleted file mode /m.test(c)) ? "removed"
      : sections.some((x) => x.files.some((f) => f.hunks.length)) ? "ok" : "empty";
  }
  return { headSha, patch, files: [...byPath.values()].flatMap((x) => x.flatMap((y) => y.files)), states };
}

const existsAt = (root: string, p: string): boolean => { try { lstatSync(join(root, p)); return true; } catch { return false; } };
