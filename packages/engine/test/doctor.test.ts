import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor } from "../src/doctor.js";

// A fake `claude` whose --version hangs, put first on PATH.
let bin: string;
let oldPath: string | undefined;
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "council-doctor-test-"));
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexec sleep 30\n");
  chmodSync(join(bin, "claude"), 0o755);
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
});
afterAll(() => {
  process.env.PATH = oldPath;
  rmSync(bin, { recursive: true, force: true });
});

describe("doctor", () => {
  it("kills a hung version probe on abort and reports it cancelled", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t0 = Date.now();
    const [r] = await doctor(["claude"], { signal: ac.signal });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r).toMatchObject({ memberId: "claude", ok: false, error: "cancelled" });
  });

  it("times out a hung version probe", async () => {
    const [r] = await doctor(["claude"], { timeoutMs: 100 });
    expect(r).toMatchObject({ memberId: "claude", ok: false });
    expect(r.error).toMatch(/timed out/);
  });
});
