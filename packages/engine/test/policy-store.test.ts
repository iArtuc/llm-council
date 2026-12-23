import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { anyPolicy, clearPolicy, PolicyError, readPolicy, writePolicy } from "../src/adapters/policy-store.js";

let home: string;
const WS = "/work/space";
const dir = () => join(home, ".council-workspace-policies");
const file = (ws = WS) => join(dir(), `${createHash("sha256").update(ws).digest("hex")}.json`);
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "council-pol-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("policy store", () => {
  it("writes 0600 in a 0700 dir and reads it back; a new write replaces the whole rule", async () => {
    await writePolicy(home, WS, { localOnly: true, noSave: true });
    expect(await readPolicy(home, WS)).toEqual({ version: 1, workspace: WS, localOnly: true, noSave: true });
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(statSync(dir()).mode & 0o777).toBe(0o700);
    await writePolicy(home, WS, { localOnly: false, noSave: true });
    expect(await readPolicy(home, WS)).toMatchObject({ localOnly: false, noSave: true });
    expect(readdirSync(dir())).toHaveLength(1); // no temp file left
  });

  it("clear removes the file and is idempotent", async () => {
    await writePolicy(home, WS, { localOnly: true, noSave: false });
    await clearPolicy(home, WS);
    await clearPolicy(home, WS);
    expect(await readPolicy(home, WS)).toBeNull();
  });

  it("missing dir or file reads as unset", async () => {
    expect(await readPolicy(home, WS)).toBeNull();
  });

  const bad: Array<[string, () => void]> = [
    ["corrupt JSON", () => writeFileSync(file(), "{nope", { mode: 0o600 })],
    ["symlinked file", () => { writeFileSync(join(home, "t.json"), "{}", { mode: 0o600 }); symlinkSync(join(home, "t.json"), file()); }],
    ["loose file mode", () => { chmodSync(file(), 0o644); }],
    ["loose dir mode", () => { chmodSync(dir(), 0o755); }],
    ["extra key", () => writeFileSync(file(), JSON.stringify({ version: 1, workspace: WS, localOnly: true, noSave: false, x: 1 }), { mode: 0o600 })],
    ["other workspace", () => writeFileSync(file(), JSON.stringify({ version: 1, workspace: "/elsewhere", localOnly: true, noSave: false }), { mode: 0o600 })],
    ["both flags false", () => writeFileSync(file(), JSON.stringify({ version: 1, workspace: WS, localOnly: false, noSave: false }), { mode: 0o600 })],
  ];
  for (const [name, corrupt] of bad) {
    it(`fails closed on ${name}`, async () => {
      await writePolicy(home, WS, { localOnly: true, noSave: false });
      if (name === "corrupt JSON" || name === "symlinked file" || name === "extra key" || name === "other workspace" || name === "both flags false") rmSync(file());
      corrupt();
      await expect(readPolicy(home, WS)).rejects.toBeInstanceOf(PolicyError);
      await expect(clearPolicy(home, WS)).rejects.toBeInstanceOf(PolicyError);
    });
  }

  it("ignores HOME/COUNCIL_HOME and a repo .council/policy.json", async () => {
    const other = mkdtempSync(join(tmpdir(), "council-pol-other-"));
    const saved = { h: process.env.HOME, c: process.env.COUNCIL_HOME };
    process.env.HOME = other; process.env.COUNCIL_HOME = other;
    try {
      mkdirSync(join(other, ".council"));
      writeFileSync(join(other, ".council", "policy.json"), JSON.stringify({ version: 1, workspace: WS, localOnly: true, noSave: true }));
      expect(await readPolicy(home, WS)).toBeNull();
      await writePolicy(home, WS, { localOnly: true, noSave: false });
      expect(await readPolicy(home, WS)).not.toBeNull();
    } finally {
      if (saved.h === undefined) delete process.env.HOME; else process.env.HOME = saved.h;
      if (saved.c === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = saved.c;
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("anyPolicy: false for missing/empty dir, true for any json or an unsafe dir", async () => {
    expect(await anyPolicy(home)).toBe(false);
    mkdirSync(dir(), { mode: 0o700 });
    expect(await anyPolicy(home)).toBe(false);
    writeFileSync(join(dir(), ".x.1.tmp"), "");
    expect(await anyPolicy(home)).toBe(false);
    writeFileSync(join(dir(), "x.json"), "{nope");
    expect(await anyPolicy(home)).toBe(true);
    rmSync(join(dir(), "x.json"));
    chmodSync(dir(), 0o755);
    expect(await anyPolicy(home)).toBe(true);
  });
});
