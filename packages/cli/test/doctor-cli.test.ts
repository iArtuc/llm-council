import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, LocalCheck } from "@council/engine";
import { createHarness, MainHarness } from "./helpers/main-harness.js";
import { realDeps, RunDeps } from "../src/run.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => mkdtempSync(join(tmpdir(), p));
const check = (memberId: string, tag: string, install: LocalCheck["install"], reason?: string): LocalCheck => ({
  memberId, tag, private: false, endpoint: "http://127.0.0.1:1", cli: "ok", daemon: "reachable", install, ready: install === "installed", ...(reason ? { reason } : {}),
});
const TAGS: Record<string, string> = { "local-qwen": "qwen3.5:27b", "local-deepseek": "deepseek-r1:32b", "local-gemma": "gemma4:26b" };

let h: MainHarness;
const extra: string[] = [];
const servers: Server[] = [];
beforeEach(() => { h = createHarness(); });
afterEach(() => {
  h.cleanup();
  for (const d of extra.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});

function stubs(readyIds: string[] = ["local-qwen", "local-deepseek", "local-gemma"]) {
  const doctor = vi.fn(async (ids: string[]) => ids.map((memberId) => ({ memberId, ok: true, version: "2.1.0" })));
  const readiness = vi.fn(async (ids: string[], _o: unknown) =>
    ids.map((id) => (readyIds.includes(id) ? check(id, TAGS[id], "installed") : check(id, TAGS[id], "missing", "not in /api/tags"))));
  return { doctor, readiness, deps: { doctor, readiness } as Partial<RunDeps> };
}

describe("council doctor", () => {
  it("prints a CLI version for a hosted member", async () => {
    const s = stubs();
    const r = await h.run(["doctor", "--members", "claude"], { deps: s.deps });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("✓ claude 2.1.0");
  });
  it("prints the readiness line for a ready and a missing local member", async () => {
    const ok = await h.run(["doctor", "--members", "local-qwen"], { deps: stubs().deps });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("✓ local-qwen qwen3.5:27b installed");
    const miss = await h.run(["doctor", "--members", "local-qwen"], { deps: stubs([]).deps });
    expect(miss.code).toBe(1);
    expect(miss.stdout).toContain("✗ local-qwen qwen3.5:27b missing: not in /api/tags");
  });
  it("rejects an unknown member with exit 2 and no probe", async () => {
    const s = stubs();
    const r = await h.run(["doctor", "--members", "claude,bogus"], { deps: s.deps });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown member");
    expect(s.doctor).not.toHaveBeenCalled();
  });
  it("--all splits hosted and local members; plain doctor checks the default roster", async () => {
    const s = stubs();
    await h.run(["doctor", "--all"], { deps: s.deps });
    expect(s.doctor.mock.calls[0][0]).toEqual(["claude", "codex", "gemini"]);
    expect(s.readiness.mock.calls[0][0]).toEqual(["local-qwen", "local-deepseek", "local-gemma"]);
    const p = stubs();
    await h.run(["doctor"], { deps: p.deps });
    expect([...p.doctor.mock.calls.flatMap((c) => c[0]), ...p.readiness.mock.calls.flatMap((c) => c[0])].sort()).toEqual([...DEFAULTS.members].sort());
  });
  it("an unparseable OLLAMA_HOST exits 2 only when a local member is checked", async () => {
    const env = { OLLAMA_HOST: "ftp://x" };
    expect((await h.run(["doctor", "--members", "local-qwen"], { deps: stubs().deps, env })).code).toBe(2);
    expect((await h.run(["doctor", "--members", "claude"], { deps: stubs().deps, env })).code).toBe(0);
  });
  it("sends no HTTP with the harness defaults: locals go through the fail-closed doctor", async () => {
    const r = await h.run(["doctor", "--members", "local-qwen"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("not available in the test harness");
  });
});

describe("council doctor under a workspace policy", () => {
  let repo: string, bin: string;
  beforeEach(() => {
    repo = mk("council-doc-repo-"); bin = mk("council-doc-bin-"); extra.push(repo, bin);
    symlinkSync(GIT, join(bin, "git"));
    execFileSync(GIT, ["init", "-q"], { cwd: repo });
  });
  const ctx = (deps: Partial<RunDeps>, env: Record<string, string | undefined> = { OLLAMA_HOST: undefined }) => ({ cwd: repo, path: bin, deps, env });
  const setLocalOnly = async () => expect((await h.run(["workspace", "policy", "--local-only"], { cwd: repo, path: bin })).code).toBe(0);

  it("excludes hosted members and checks locals on the private path", async () => {
    await setLocalOnly();
    const s = stubs();
    const r = await h.run(["doctor", "--all"], ctx(s.deps));
    expect(r.code).toBe(0);
    for (const id of ["claude", "codex", "gemini"]) expect(r.stdout).toContain(`- ${id} excluded by workspace policy (local-only)`);
    expect(s.readiness.mock.calls[0][0]).toEqual(["local-qwen", "local-deepseek", "local-gemma"]);
    expect(s.readiness.mock.calls[0][1]).toMatchObject({ privateEndpoint: { host: "127.0.0.1", port: 11434 } });
    expect(s.doctor).not.toHaveBeenCalled();
  });
  it("refuses with no local member, or a non-loopback OLLAMA_HOST", async () => {
    await setLocalOnly();
    const a = await h.run(["doctor", "--members", "claude"], ctx(stubs().deps));
    expect(a.code).toBe(2);
    expect(a.stderr).toContain("requires at least one local Ollama member");
    const b = await h.run(["doctor", "--members", "local-qwen"], ctx(stubs().deps, { OLLAMA_HOST: "http://10.0.0.5:11434" }));
    expect(b.code).toBe(2);
  });
  it("exits 2 when the policy cannot be read", async () => {
    await setLocalOnly();
    const dir = join(h.policyHome, ".council-workspace-policies");
    chmodSync(join(dir, readdirSync(dir)[0]), 0o644);
    const r = await h.run(["doctor", "--members", "local-qwen"], ctx(stubs().deps));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Cannot verify workspace policy");
  });
});

describe("council doctor, see it run", () => {
  it("reports a missing model from the real check, sending only GET /api/tags", async () => {
    const paths: string[] = [];
    const srv = createServer((req, res) => { paths.push(req.url ?? ""); res.writeHead(200, { "content-type": "application/json" }); res.end('{"models":[]}'); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    servers.push(srv);
    const bin = mk("council-doc-fake-"); extra.push(bin);
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ollama"), "#!/bin/sh\necho ollama version is 0.9.0\n");
    chmodSync(join(bin, "ollama"), 0o755);
    const r = await h.run(["doctor", "--members", "local-qwen"], {
      path: bin, env: { OLLAMA_HOST: `127.0.0.1:${(srv.address() as AddressInfo).port}` },
      deps: { doctor: realDeps.doctor, readiness: realDeps.readiness },
    });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("qwen3.5:27b");
    expect(r.stdout).toContain("missing");
    expect(paths).toEqual(["/api/tags"]);
  });
});
