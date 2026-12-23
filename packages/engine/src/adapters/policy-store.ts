import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { WorkspacePolicy } from "../policy.js";

/** The workspace policy's only fs-I/O site. Every function takes the account home explicitly:
 *  HOME/COUNCIL_HOME are never consulted, so neither a repo nor an env var can redirect it. */
export class PolicyError extends Error {}

const DIR_NAME = ".council-workspace-policies";
const KEYS = ["localOnly", "noSave", "version", "workspace"];

export const policyDir = (home: string) => join(home, DIR_NAME);
const policyFile = (home: string, workspace: string) =>
  join(policyDir(home), `${createHash("sha256").update(workspace).digest("hex")}.json`);
const errno = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;

/** Owned by this user, not a symlink, no group/other access. */
function checkSafe(st: Stats, path: string, kind: "file" | "directory"): void {
  if (st.isSymbolicLink()) throw new PolicyError(`${path} is a symlink`);
  if (kind === "directory" ? !st.isDirectory() : !st.isFile()) throw new PolicyError(`${path} is not a ${kind}`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new PolicyError(`${path} is not owned by this user`);
  if (st.mode & 0o077) throw new PolicyError(`${path} has loose permissions (expected owner-only)`);
}

/** Resolves false when the directory is absent; throws PolicyError when it is unsafe. */
async function verifyDir(home: string): Promise<boolean> {
  const dir = policyDir(home);
  try {
    checkSafe(await lstat(dir), dir, "directory");
    return true;
  } catch (e) {
    if (errno(e) === "ENOENT") return false;
    if (e instanceof PolicyError) throw e;
    throw new PolicyError(`cannot read ${dir}: ${(e as Error).message}`);
  }
}

export async function readPolicy(home: string, workspace: string): Promise<WorkspacePolicy | null> {
  if (!(await verifyDir(home))) return null;
  const file = policyFile(home, workspace);
  let raw: string;
  try {
    checkSafe(await lstat(file), file, "file");
    raw = await readFile(file, "utf8");
  } catch (e) {
    if (errno(e) === "ENOENT") return null;
    if (e instanceof PolicyError) throw e;
    throw new PolicyError(`cannot read ${file}: ${(e as Error).message}`);
  }
  let p: any;
  try { p = JSON.parse(raw); } catch { throw new PolicyError(`${file} is not valid JSON`); }
  const ok = p && typeof p === "object" && !Array.isArray(p)
    && Object.keys(p).sort().join() === KEYS.join()
    && p.version === 1 && typeof p.workspace === "string"
    && typeof p.localOnly === "boolean" && typeof p.noSave === "boolean" && (p.localOnly || p.noSave);
  if (!ok) throw new PolicyError(`${file} does not match the policy format`);
  if (p.workspace !== workspace) throw new PolicyError(`${file} belongs to another workspace`);
  return p as WorkspacePolicy;
}

export async function writePolicy(home: string, workspace: string, flags: { localOnly: boolean; noSave: boolean }): Promise<void> {
  const dir = policyDir(home);
  try { await mkdir(dir, { mode: 0o700 }); } catch (e) { if (errno(e) !== "EEXIST") throw new PolicyError(`cannot create ${dir}: ${(e as Error).message}`); }
  await verifyDir(home);
  const file = policyFile(home, workspace);
  const tmp = join(dir, `.${createHash("sha256").update(workspace).digest("hex")}.${process.pid}.tmp`);
  const body: WorkspacePolicy = { version: 1, workspace, localOnly: flags.localOnly, noSave: flags.noSave };
  try {
    await writeFile(tmp, JSON.stringify(body, null, 2), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw new PolicyError(`cannot write ${file}: ${(e as Error).message}`);
  }
}

/** Verifies first, so a corrupt or unsafe file is refused rather than silently removed. */
export async function clearPolicy(home: string, workspace: string): Promise<void> {
  await readPolicy(home, workspace);
  await rm(policyFile(home, workspace), { force: true });
}

/** True when any policy may exist for the account: any `*.json` entry, or a directory that cannot be verified. */
export async function anyPolicy(home: string): Promise<boolean> {
  try {
    if (!(await verifyDir(home))) return false;
    return (await readdir(policyDir(home))).some((n) => n.endsWith(".json"));
  } catch {
    return true;
  }
}
