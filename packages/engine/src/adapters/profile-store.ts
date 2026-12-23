import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Profile, isValidProfile, validateProfileName } from "../profile.js";
import { resolveCouncilHome } from "./store.js";

function profilesDir(): string {
  return join(resolveCouncilHome(), "profiles");
}

/** Path-contained `<dir>/<name>.json`; throws if the name is invalid or escapes the dir. */
function safePath(name: string): string {
  if (!validateProfileName(name)) throw new Error(`invalid profile name: ${JSON.stringify(name)}`);
  const dir = profilesDir();
  const p = join(dir, `${name}.json`);
  if (!resolve(p).startsWith(resolve(dir) + sep)) throw new Error("path escapes profiles directory");
  return p;
}

/** Write a profile to `<home>/profiles/<name>.json` (0600), creating the dir (0700).
 *  Overwrites silently. Returns the written path. */
export async function saveProfile(profile: Profile): Promise<string> {
  const p = safePath(profile.name);
  await mkdir(profilesDir(), { recursive: true, mode: 0o700 });
  await writeFile(p, JSON.stringify(profile, null, 2), { mode: 0o600 });
  return p;
}

/** Read a profile; returns null if it is missing or fails the structural guard. */
export async function loadProfile(name: string): Promise<Profile | null> {
  const p = safePath(name);
  let raw: string;
  try {
    raw = await readFile(p, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isValidProfile(parsed) || parsed.name !== name) return null;
  return parsed;
}

/** List all valid profiles, sorted by name ascending; skips corrupt/invalid files. */
export async function listProfiles(): Promise<Profile[]> {
  let files: string[];
  try {
    files = await readdir(profilesDir());
  } catch (e: any) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const profiles: Profile[] = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const name = f.slice(0, -5);
    if (!validateProfileName(name)) continue;
    const loaded = await loadProfile(name);
    if (loaded) profiles.push(loaded);
  }
  profiles.sort((a, b) => a.name.localeCompare(b.name));
  return profiles;
}

/** Delete a profile. Returns true if a file was removed, false if it did not exist. */
export async function deleteProfile(name: string): Promise<boolean> {
  const p = safePath(name);
  try {
    await rm(p);
    return true;
  } catch (e: any) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
}

const DEFAULT_POINTER = ".default";

/** Point the default profile at `name` (atomic temp-file + rename, 0600). Throws on an invalid name. */
export async function setDefaultProfile(name: string): Promise<void> {
  safePath(name);
  const dir = profilesDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `${DEFAULT_POINTER}.${process.pid}.tmp`);
  await writeFile(tmp, name, { mode: 0o600 });
  await rename(tmp, join(dir, DEFAULT_POINTER));
}

/** The stored default-profile name, or null when no pointer exists. The target is not checked. */
export async function readDefaultProfile(): Promise<string | null> {
  try {
    return (await readFile(join(profilesDir(), DEFAULT_POINTER), "utf8")).trim();
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

export async function clearDefaultProfile(): Promise<void> {
  await rm(join(profilesDir(), DEFAULT_POINTER), { force: true });
}
