import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withEmptyCwd } from "../src/review-eval.js";

describe("withEmptyCwd (live review eval runs members away from the answer key)", () => {
  it("runs inside a fresh empty dir, then restores cwd and removes the dir", async () => {
    const orig = process.cwd();
    let inside = "";
    await withEmptyCwd(async () => {
      inside = process.cwd();
      expect(readdirSync(inside)).toEqual([]);
      expect(realpathSync(inside)).not.toBe(realpathSync(orig));
    });
    expect(process.cwd()).toBe(orig);
    expect(existsSync(inside)).toBe(false);
  });
  it("restores cwd and cleans up when the run throws", async () => {
    const orig = process.cwd();
    let inside = "";
    await expect(withEmptyCwd(async () => { inside = process.cwd(); throw new Error("boom"); })).rejects.toThrow("boom");
    expect(process.cwd()).toBe(orig);
    expect(existsSync(inside)).toBe(false);
  });
  it("hides env vars that point at the checkout and restores the env afterwards", async () => {
    const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
    const before = { ...process.env };
    Object.assign(process.env, { INIT_CWD: root, PNPM_SCRIPT_SRC_DIR: root, npm_package_json: `${root}/package.json`, SENTINEL_REPO_HINT: `${root}/evals`, PWD: root, OLDPWD: root });
    const snapshot = { ...process.env };
    try {
      let inside: NodeJS.ProcessEnv = {};
      await withEmptyCwd(async () => { inside = { ...process.env }; });
      for (const k of ["INIT_CWD", "PNPM_SCRIPT_SRC_DIR", "npm_package_json", "SENTINEL_REPO_HINT", "PWD", "OLDPWD"]) expect(inside[k], k).toBeUndefined();
      for (const [k, v] of Object.entries(inside)) if (k !== "PATH") expect(v, k).not.toContain(root);
      expect(inside.HOME).toBe(snapshot.HOME);
      expect(process.env).toEqual(snapshot);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
      Object.assign(process.env, before);
    }
  });
  it("makes relative PATH entries absolute against the invoking dir for the run, then restores PATH", async () => {
    const orig = process.cwd(), path = process.env.PATH;
    process.env.PATH = ["./bin", path].join(delimiter);
    try {
      let inside = "";
      await withEmptyCwd(async () => { inside = process.env.PATH!; });
      expect(inside.split(delimiter)[0]).toBe(resolve(orig, "bin"));
      expect(process.env.PATH).toBe(["./bin", path].join(delimiter));
    } finally { process.env.PATH = path; }
  });
});
