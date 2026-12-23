import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { MAX_ARTIFACT_CHARS } from "@council/engine";

/** UTF-8 is at most 3 bytes per UTF-16 unit, so a bigger file is over the limit without being read. */
const MAX_FILE_BYTES = 3 * MAX_ARTIFACT_CHARS;

/** Heading between a Git diff and its attached context files in one artifact. */
export const CONTEXT_HEADING = "=== SUPPLEMENTAL CONTEXT FILES (working tree, reference only) ===";

/** Evidence follow-ups: `budget` replaces the artifact cap in the fit check; `reportIds` frames file n as report Rn. */
export interface CaptureOptions { budget?: number; reportIds?: true }

export class FileCaptureError extends Error {}

export interface CapturedFile { path: string; bytes: number; chars: number }
export interface FileRow { path: string; bytes: number; chars?: number }
export interface FileCapture {
  /** Framed text; empty when a file is over the read bound or the bundle is over the limit. */
  artifact: string;
  chars: number;
  /** The record manifest; empty when the artifact is. */
  files: CapturedFile[];
  /** Preview rows: chars unknown for a file over the read bound. */
  rows: FileRow[];
  overLimit: boolean;
  overFile?: { arg: string; bytes: number };
}

const bad = (arg: string, why: string): never => { throw new FileCaptureError(`--file "${arg}": ${why}`); };

const inside = (p: string, ws: string): boolean => p === ws || p.startsWith(ws + sep);
function errCode(e: unknown): string { return (e as NodeJS.ErrnoException).code ?? "error"; }

/** The real parent directory and leaf name of `arg`, walking its literal components in order so a `..`
 *  never hides a missing, non-directory or symlinked component. Below the workspace every directory must
 *  be real; above it symlinks resolve (macOS /var), but landing below the workspace root that way is refused. */
function locate(arg: string, cwd: string, ws: string): { dir: string; name: string } {
  const parts = arg.split(sep);
  const name = parts.pop() ?? "";
  if (name === "" || name === "." || name === "..") bad(arg, "not a regular file");
  let cur = isAbsolute(arg) ? sep : realpathSync(cwd);
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") { cur = dirname(cur); continue; }
    const next = join(cur, part);
    if (inside(cur, ws)) {
      let st;
      try { st = lstatSync(next); } catch (e) { return bad(arg, `cannot read (${errCode(e)})`); }
      if (st.isSymbolicLink()) bad(arg, "symlinked directory");
      if (!st.isDirectory()) bad(arg, "cannot read (ENOTDIR)");
      cur = next;
    } else {
      // A missing component out here can never lead back into the workspace.
      try { cur = realpathSync.native(next); } catch { return bad(arg, "outside the workspace"); }
      if (cur !== ws && inside(cur, ws)) bad(arg, "outside the workspace");
    }
  }
  if (!inside(cur, ws)) bad(arg, "outside the workspace");
  return { dir: cur, name };
}

/** dev:ino of the workspace root and of each directory below it down to `dir`; each must be a real directory. */
function walkDirs(arg: string, ws: string, dir: string): string {
  const ids: string[] = [];
  let cur = ws;
  for (const part of ["", ...relative(ws, dir).split(sep).filter(Boolean)]) {
    cur = join(cur, part);
    let st;
    try { st = lstatSync(cur); } catch (e) { return bad(arg, `cannot read (${errCode(e)})`); }
    if (st.isSymbolicLink() || !st.isDirectory()) bad(arg, "path changed while reading");
    if (part && existsSync(join(cur, ".git"))) bad(arg, "in a nested git workspace");
    ids.push(`${st.dev}:${st.ino}`);
  }
  return ids.join();
}

/** Test seam: runs between the directory walk and the leaf lstat/open. */
export interface CaptureHooks { afterWalk?(): void }

/** `flag` names the option in error messages; the helpers above always write `--file`, so it is swapped on the way out. */
export function captureFiles(args: string[], cwd: string, workspace: string, hooks: CaptureHooks = {}, flag = "--file", o: CaptureOptions = {}): FileCapture {
  try { return captureAll(args, cwd, workspace, hooks, flag, o); } catch (e) { throw withFlag(e, flag); }
}

function withFlag(e: unknown, flag: string): unknown {
  return e instanceof FileCaptureError && flag !== "--file" && e.message.startsWith('--file "') ? new FileCaptureError(flag + e.message.slice("--file".length)) : e;
}

/** What a contained read of one file gives: its exact bytes and decoded text, or only its size when over the read bound. */
export interface ContainedFile { label: string; buf: Buffer; text: string; /** Owner-exec bit of the opened descriptor. */ executable: boolean }
export interface ContainedOver { label: string; bytes: number }
export type ContainedRead = ContainedFile | ContainedOver;
export const isOverSize = (r: ContainedRead): r is ContainedOver => !("buf" in r);
export interface ReadHooks extends CaptureHooks {
  /** Called with the leaf's dev:ino after its lstat checks and before it is opened (the caller's duplicate check). */
  onIdentity?(key: string): void;
}

/** NUL and UTF-8 checks. */
function decode(arg: string, buf: Buffer): string {
  if (buf.includes(0)) bad(arg, "binary (NUL byte)");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf); }
  catch { return bad(arg, "invalid UTF-8"); }
}
const frameOf = (label: string, buf: Buffer, text: string, reportId?: string) =>
  `=== ${reportId ? `REPORT ${reportId} ` : ""}FILE ${JSON.stringify(label)} (${buf.length} bytes, ${text.length} chars) ===\n${text}\n`;

const hasGitPart = (arg: string) => arg.split(sep).some((c) => c.toLowerCase() === ".git");

/** One file of the workspace, read through every containment check: `locate`, the directory walk with nested-Git markers, leaf
 *  lstat/open/fstat identity, O_NOFOLLOW, the re-walk, the read bound, NUL and UTF-8. `arg` is relative to `cwd`. */
export function readContained(arg: string, cwd: string, workspace: string, hooks: ReadHooks = {}): ContainedRead {
  const ws = realpathSync(workspace);
  if (hasGitPart(arg)) bad(arg, "inside .git");
  const { dir, name } = locate(arg, cwd, ws);
  const dirIds = walkDirs(arg, ws, dir);
  hooks.afterWalk?.();
  const full = join(dir, name);
  let st;
  try { st = lstatSync(full); } catch (e) { return bad(arg, `cannot read (${errCode(e)})`); }
  if (st.isSymbolicLink()) bad(arg, "symlink");
  if (!st.isFile()) bad(arg, "not a regular file");
  hooks.onIdentity?.(`${st.dev}:${st.ino}`);
  const label = relative(ws, full).split(sep).join("/");

  let buf: Buffer;
  let executable: boolean;
  let fd: number | undefined;
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) bad(arg, "not a regular file");
    // Re-walk from the workspace root: every parent must still be the same real directory and the leaf
    // the opened file. shortcut: a parent swapped away and back within this window still goes unseen;
    // the true fix needs openat-style dir-fd walking, which Node lacks.
    const again = lstatSync(full);
    if (walkDirs(arg, ws, dir) !== dirIds || again.dev !== fst.dev || again.ino !== fst.ino) bad(arg, "path changed while reading");
    if (fst.size > MAX_FILE_BYTES) return { label, bytes: fst.size };
    executable = (fst.mode & 0o100) !== 0;
    buf = Buffer.alloc(MAX_FILE_BYTES + 1);
    let n = 0;
    for (let r = 1; r > 0 && n < buf.length;) { r = readSync(fd, buf, n, buf.length - n, null); n += r; }
    if (n > MAX_FILE_BYTES) return { label, bytes: n };
    buf = buf.subarray(0, n);
  } catch (e) {
    if (e instanceof FileCaptureError) throw e;
    return bad(arg, `cannot read (${errCode(e)})`);
  } finally { if (fd !== undefined) closeSync(fd); }
  return { label, buf, text: decode(arg, buf), executable };
}

function captureAll(args: string[], cwd: string, workspace: string, hooks: CaptureHooks, flag: string, o: CaptureOptions): FileCapture {
  const max = o.budget ?? MAX_ARTIFACT_CHARS;
  const seen = new Map<string, string>();
  const rows: FileRow[] = [];
  const files: CapturedFile[] = [];
  let artifact = "";
  let chars = 0;
  let overFile: FileCapture["overFile"];
  for (const [n, arg] of args.entries()) {
    const r = readContained(arg, cwd, workspace, { ...hooks, onIdentity: (key) => {
      const first = seen.get(key);
      if (first !== undefined) bad(arg, `duplicate of ${flag} "${first}"`);
      seen.set(key, arg);
    } });
    if (isOverSize(r)) { rows.push({ path: r.label, bytes: r.bytes }); overFile ??= { arg, bytes: r.bytes }; continue; }
    const { label, buf, text } = r;
    const frame = frameOf(label, buf, text, o.reportIds && `R${n + 1}`);
    rows.push({ path: label, bytes: buf.length, chars: text.length });
    chars += frame.length;
    // Bodies are kept only while the bundle can still fit; later files are still read and validated.
    if (chars <= max) { artifact += frame; files.push({ path: label, bytes: buf.length, chars: text.length }); }
  }
  return finish(artifact, chars, files, rows, overFile, max);
}

function finish(artifact: string, chars: number, files: CapturedFile[], rows: FileRow[], overFile: FileCapture["overFile"], max: number): FileCapture {
  if (overFile) return { artifact: "", chars: 0, files: [], rows, overLimit: true, overFile };
  if (chars > max) return { artifact: "", chars, files: [], rows, overLimit: false };
  return { artifact, chars, files, rows, overLimit: false };
}

export interface AsyncCaptureOptions extends CaptureHooks { signal?: AbortSignal }

/** Same rules and result as `captureFiles`, read with fs/promises; the signal is checked before each file and
 *  between its stat, open, read and re-check steps, after every read and before returning; an abort rejects with the signal's AbortError. */
export async function captureFilesAsync(args: string[], cwd: string, workspace: string, opts: AsyncCaptureOptions = {}, flag = "--file", o: CaptureOptions = {}): Promise<FileCapture> {
  try { return await captureAllAsync(args, cwd, workspace, opts, flag, o); } catch (e) { throw withFlag(e, flag); }
}

/** `readContained` with fs/promises; the signal is checked before the walk and between the stat, open, read and re-check steps,
 *  after every read and before returning; an abort rejects with the signal's AbortError. */
export async function readContainedAsync(arg: string, cwd: string, workspace: string, opts: ReadHooks & { signal?: AbortSignal } = {}): Promise<ContainedRead> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const ws = realpathSync(workspace);
  if (hasGitPart(arg)) bad(arg, "inside .git");
  // shortcut: the directory walk stays synchronous (a few lstat calls per path); only the file stat/open/read are async.
  const { dir, name } = locate(arg, cwd, ws);
  const dirIds = walkDirs(arg, ws, dir);
  opts.afterWalk?.();
  signal?.throwIfAborted();
  const full = join(dir, name);
  let st;
  try { st = await lstat(full); } catch (e) { return bad(arg, `cannot read (${errCode(e)})`); }
  if (st.isSymbolicLink()) bad(arg, "symlink");
  if (!st.isFile()) bad(arg, "not a regular file");
  opts.onIdentity?.(`${st.dev}:${st.ino}`);
  const label = relative(ws, full).split(sep).join("/");

  let buf: Buffer;
  let executable: boolean;
  let fh;
  try {
    signal?.throwIfAborted();
    fh = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const fst = await fh.stat();
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) bad(arg, "not a regular file");
    signal?.throwIfAborted();
    const again = await lstat(full);
    if (walkDirs(arg, ws, dir) !== dirIds || again.dev !== fst.dev || again.ino !== fst.ino) bad(arg, "path changed while reading");
    if (fst.size > MAX_FILE_BYTES) return { label, bytes: fst.size };
    executable = (fst.mode & 0o100) !== 0;
    signal?.throwIfAborted();
    buf = Buffer.alloc(MAX_FILE_BYTES + 1);
    let n = 0;
    for (let r = 1; r > 0 && n < buf.length;) { r = (await fh.read(buf, n, buf.length - n, null)).bytesRead; n += r; signal?.throwIfAborted(); }
    if (n > MAX_FILE_BYTES) return { label, bytes: n };
    buf = buf.subarray(0, n);
  } catch (e) {
    if (e instanceof FileCaptureError || signal?.aborted) throw e;
    return bad(arg, `cannot read (${errCode(e)})`);
  } finally { await fh?.close(); }
  return { label, buf, text: decode(arg, buf), executable };
}

async function captureAllAsync(args: string[], cwd: string, workspace: string, opts: AsyncCaptureOptions, flag: string, o: CaptureOptions): Promise<FileCapture> {
  const { signal } = opts;
  const max = o.budget ?? MAX_ARTIFACT_CHARS;
  const seen = new Map<string, string>();
  const rows: FileRow[] = [];
  const files: CapturedFile[] = [];
  let artifact = "";
  let chars = 0;
  let overFile: FileCapture["overFile"];
  for (const [n, arg] of args.entries()) {
    const r = await readContainedAsync(arg, cwd, workspace, { ...opts, onIdentity: (key) => {
      const first = seen.get(key);
      if (first !== undefined) bad(arg, `duplicate of ${flag} "${first}"`);
      seen.set(key, arg);
    } });
    if (isOverSize(r)) { rows.push({ path: r.label, bytes: r.bytes }); overFile ??= { arg, bytes: r.bytes }; continue; }
    const { label, buf, text } = r;
    const frame = frameOf(label, buf, text, o.reportIds && `R${n + 1}`);
    rows.push({ path: label, bytes: buf.length, chars: text.length });
    chars += frame.length;
    if (chars <= max) { artifact += frame; files.push({ path: label, bytes: buf.length, chars: text.length }); }
  }
  signal?.throwIfAborted(); // an abort during the last file (or an over-limit `continue`) is not a success
  return finish(artifact, chars, files, rows, overFile, max);
}

/** One row per file, then the size line (the same text a normal run puts on stderr). */
export function formatFilePreview(c: FileCapture, max: number): string {
  const rows = c.rows.map((r) => `${JSON.stringify(r.path)}  ${r.bytes} bytes, ${r.chars === undefined ? "over limit" : `${r.chars} chars`}`);
  return [...rows, c.overLimit ? `size: over limit / ${max}` : `size: ${c.chars} / ${max} (with headers)`].join("\n");
}

/** Why the capture cannot run, or undefined when it fits. */
export function formatFileOverflow(c: FileCapture, max: number, flag = "--file"): string | undefined {
  if (c.overFile) return `${flag} "${c.overFile.arg}": ${c.overFile.bytes} bytes, over the ${max}-char limit. Remove a ${flag} and retry.`;
  if (c.chars > max) return `file artifact is ${c.chars} chars including headers (limit ${max}). Remove a ${flag} and retry.`;
  return undefined;
}
