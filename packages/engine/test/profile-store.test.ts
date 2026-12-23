import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveProfile, loadProfile, listProfiles, deleteProfile, setDefaultProfile, readDefaultProfile, clearDefaultProfile } from "../src/adapters/profile-store.js";
import { Profile } from "../src/profile.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "council-prof-"));
  process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  delete process.env.COUNCIL_HOME;
  rmSync(home, { recursive: true, force: true });
});

const prof = (name: string, over: Partial<Profile> = {}): Profile => ({
  name, savedAt: "2026-06-18T00:00:00.000Z",
  mode: "ask", effort: "medium", members: ["claude", "codex"],
  rounds: "auto", chairman: { mode: "fixed", id: "claude" }, ...over,
});

describe("saveProfile / loadProfile", () => {
  it("round-trips a profile", async () => {
    const p = prof("quick-ask");
    const path = await saveProfile(p);
    expect(path.endsWith("quick-ask.json")).toBe(true);
    const loaded = await loadProfile("quick-ask");
    expect(loaded).toEqual(p);
  });
  it("overwrites an existing profile silently", async () => {
    await saveProfile(prof("dup", { effort: "low" }));
    await saveProfile(prof("dup", { effort: "high" }));
    expect((await loadProfile("dup"))?.effort).toBe("high");
  });
  it("returns null for a missing profile", async () => {
    expect(await loadProfile("nope")).toBeNull();
  });
  it("returns null for corrupt JSON", async () => {
    mkdirSync(join(home, "profiles"), { recursive: true });
    writeFileSync(join(home, "profiles", "bad.json"), "{ not json");
    expect(await loadProfile("bad")).toBeNull();
  });
  it("rejects an invalid name on save", async () => {
    await expect(saveProfile(prof("../escape"))).rejects.toThrow();
  });
  it("rejects an invalid name on load", async () => {
    await expect(loadProfile("../escape")).rejects.toThrow();
  });
});

describe("listProfiles", () => {
  it("returns an empty array when the dir is absent", async () => {
    expect(await listProfiles()).toEqual([]);
  });
  it("lists profiles sorted by name, skipping corrupt files", async () => {
    await saveProfile(prof("zeta"));
    await saveProfile(prof("alpha"));
    mkdirSync(join(home, "profiles"), { recursive: true });
    writeFileSync(join(home, "profiles", "broken.json"), "nope");
    const names = (await listProfiles()).map((p) => p.name);
    expect(names).toEqual(["alpha", "zeta"]);
  });
});

describe("deleteProfile", () => {
  it("deletes an existing profile and reports true", async () => {
    await saveProfile(prof("temp"));
    expect(await deleteProfile("temp")).toBe(true);
    expect(await loadProfile("temp")).toBeNull();
  });
  it("reports false for a missing profile", async () => {
    expect(await deleteProfile("ghost")).toBe(false);
  });
});

describe("default profile pointer", () => {
  it("set then read returns the name; clear then read returns null; clear twice is fine", async () => {
    expect(await readDefaultProfile()).toBeNull();
    await setDefaultProfile("fast");
    expect(await readDefaultProfile()).toBe("fast");
    await clearDefaultProfile();
    expect(await readDefaultProfile()).toBeNull();
    await clearDefaultProfile();
  });
  it("writes the pointer 0600 and listProfiles ignores it", async () => {
    await saveProfile(prof("fast"));
    await setDefaultProfile("fast");
    expect(statSync(join(home, "profiles", ".default")).mode & 0o777).toBe(0o600);
    expect((await listProfiles()).map((p) => p.name)).toEqual(["fast"]);
  });
  it("rejects an invalid name", async () => {
    await expect(setDefaultProfile("../x")).rejects.toThrow();
  });
});
