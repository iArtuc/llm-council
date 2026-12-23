import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLocalReadiness, localCheckLine, LocalCheck, parseOllamaCliHost, parseOllamaHost, verifyLocalOllama } from "../src/index.js";
import { OLLAMA_VERIFY_TIMEOUT_MS } from "../src/config.js";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
const servers: Server[] = [];
const seen: string[] = [];
const remotes: string[] = [];

async function stub(handler: Handler): Promise<number> {
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { seen.push(`${req.method} ${req.url}`); remotes.push(req.socket.remoteAddress ?? ""); handler(req, res, body); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  servers.push(srv);
  return (srv.address() as AddressInfo).port;
}
const json = (res: ServerResponse, code: number, v: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
const tagsStub = (names: string[]) => stub((_q, res) => json(res, 200, { models: names.map((name) => ({ name, model: name })) }));
const ALL = ["qwen3.5:27b", "deepseek-r1:32b", "gemma4:26b"];

let withCli: string, withoutCli: string, marker: string;
beforeAll(() => {
  const mk = (version: string, dir: string) => {
    writeFileSync(join(dir, "ollama"), `#!/bin/sh\necho ${version} >> "${marker}-${version}"\necho ollama version is ${version}\n`);
    chmodSync(join(dir, "ollama"), 0o755);
  };
  withCli = mkdtempSync(join(tmpdir(), "ready-cli-"));
  withoutCli = mkdtempSync(join(tmpdir(), "ready-nocli-"));
  marker = join(withoutCli, "ran");
  mk("0.9.0", withCli);
});
afterAll(() => { rmSync(withCli, { recursive: true, force: true }); rmSync(withoutCli, { recursive: true, force: true }); });
afterEach(() => { for (const s of servers.splice(0)) s.close(); });
afterAll(() => {
  const allowed = new Set(["GET /api/tags", "GET /ollama/api/tags", "GET /api/status", "POST /api/show"]);
  expect(seen.filter((s) => !allowed.has(s))).toEqual([]); // no generation, ever
  expect(remotes.every((a) => a === "127.0.0.1" || a === "::ffff:127.0.0.1")).toBe(true);
});

const env = (port: number, extra: Record<string, string> = {}) => ({ PATH: withCli, OLLAMA_HOST: `http://127.0.0.1:${port}`, ...extra });
const first = (cs: LocalCheck[]) => cs[0];

describe("ollama readiness (ordinary)", () => {
  it("reports all three installed from one GET /api/tags", async () => {
    const port = await tagsStub(ALL);
    seen.length = 0;
    const cs = await checkLocalReadiness(["local-qwen", "local-deepseek", "local-gemma"], { env: env(port) });
    expect(cs.map((c) => [c.install, c.ready, c.cli])).toEqual([["installed", true, "ok"], ["installed", true, "ok"], ["installed", true, "ok"]]);
    expect(seen).toEqual(["GET /api/tags"]);
  });
  it("honours the qwen override and the omitted :latest tag", async () => {
    const p1 = await tagsStub(["qwen3:8b"]);
    const c1 = first(await checkLocalReadiness(["local-qwen"], { env: env(p1, { COUNCIL_LOCAL_MODEL: "qwen3:8b" }) }));
    expect([c1.tag, c1.install]).toEqual(["qwen3:8b", "installed"]);
    const p2 = await tagsStub(["qwen3:latest"]);
    expect(first(await checkLocalReadiness(["local-qwen"], { env: env(p2, { COUNCIL_LOCAL_MODEL: "qwen3" }) })).install).toBe("installed");
  });
  it("misses on an exact-tag mismatch", async () => {
    const port = await tagsStub(["qwen3.5:14b"]);
    expect(first(await checkLocalReadiness(["local-qwen"], { env: env(port) }))).toMatchObject({ install: "missing", ready: false, daemon: "reachable" });
  });
  it("reaches a host with no scheme", async () => {
    const port = await tagsStub(ALL);
    seen.length = 0;
    await checkLocalReadiness(["local-qwen"], { env: { PATH: withCli, OLLAMA_HOST: `127.0.0.1:${port}` } });
    expect(seen).toEqual(["GET /api/tags"]);
  });
  it("runs the version probe with the given env, not the process env", async () => {
    const other = mkdtempSync(join(tmpdir(), "ready-other-"));
    writeFileSync(join(other, "ollama"), `#!/bin/sh\necho 0.0.1 >> "${marker}-0.0.1"\necho ollama version is 0.0.1\n`);
    chmodSync(join(other, "ollama"), 0o755);
    const old = process.env.PATH;
    process.env.PATH = other;
    try {
      const port = await tagsStub(ALL);
      expect(first(await checkLocalReadiness(["local-qwen"], { env: env(port) })).cli).toBe("ok");
    } finally { process.env.PATH = old; rmSync(other, { recursive: true, force: true }); }
    expect(existsSync(`${marker}-0.9.0`)).toBe(true);
    expect(existsSync(`${marker}-0.0.1`)).toBe(false);
  });
  it("reports a missing CLI while the model is installed", async () => {
    const port = await tagsStub(ALL);
    expect(first(await checkLocalReadiness(["local-qwen"], { env: env(port, { PATH: withoutCli }) }))).toMatchObject({ cli: "missing", ready: false, install: "installed" });
  });
  it("reports a refused connection as unreachable", async () => {
    const port = await stub(() => {});
    await new Promise<void>((r) => servers.pop()!.close(() => r()));
    expect(first(await checkLocalReadiness(["local-qwen"], { env: env(port) }))).toMatchObject({ daemon: "unreachable", install: "unknown", ready: false });
  });
  it("treats a malformed body as unknown but reachable", async () => {
    for (const body of ["not json", "{}"]) {
      const port = await stub((_q, res) => { res.writeHead(200); res.end(body); });
      expect(first(await checkLocalReadiness(["local-qwen"], { env: env(port) }))).toMatchObject({ daemon: "reachable", install: "unknown" });
    }
  });
  it("treats malformed /api/tags entries as unknown without throwing", async () => {
    for (const models of [[null], [1], [{}], [{ name: 1 }], ["qwen3.5:27b"]]) {
      const port = await stub((_q, res) => json(res, 200, { models }));
      expect(first(await checkLocalReadiness(["local-qwen"], { env: env(port) })), JSON.stringify(models)).toMatchObject({ daemon: "reachable", install: "unknown", ready: false });
    }
  });
  it("keeps the OLLAMA_HOST base path for /api/tags", async () => {
    const port = await stub((_q, res) => json(res, 200, { models: ALL.map((name) => ({ name })) }));
    seen.length = 0;
    const c = first(await checkLocalReadiness(["local-qwen"], { env: env(port, { OLLAMA_HOST: `http://127.0.0.1:${port}/ollama` }) }));
    expect(seen).toEqual(["GET /ollama/api/tags"]);
    expect(c.install).toBe("installed");
    expect(parseOllamaCliHost("https://proxy.example/ollama/")).toMatchObject({ host: "proxy.example", port: 443, path: "/ollama" });
  });
  it("accepts bare and bracketed IPv6 hosts as Ollama does", () => {
    expect(parseOllamaCliHost("::1")).toMatchObject({ protocol: "http", host: "::1", port: 11434, url: "http://[::1]:11434" });
    expect(parseOllamaCliHost("[::1]")).toMatchObject({ host: "::1", port: 11434 });
    expect(parseOllamaCliHost("[::1]:8080")).toMatchObject({ host: "::1", port: 8080 });
    expect(parseOllamaCliHost("http://fe80::1")).toMatchObject({ host: "fe80::1", port: 80 });
    expect(() => parseOllamaCliHost("a:b:c")).toThrow();
  });
  it("matches an omitted tag after a registry port", async () => {
    const port = await tagsStub(["registry.example:5000/team/qwen:latest"]);
    const c = first(await checkLocalReadiness(["local-qwen"], { env: env(port, { COUNCIL_LOCAL_MODEL: "registry.example:5000/team/qwen" }) }));
    expect([c.tag, c.install]).toEqual(["registry.example:5000/team/qwen", "installed"]);
  });
  it("resolves an empty COUNCIL_LOCAL_MODEL to the default tag", async () => {
    const port = await tagsStub(ALL);
    const c = first(await checkLocalReadiness(["local-qwen"], { env: env(port, { COUNCIL_LOCAL_MODEL: "" }) }));
    expect([c.tag, c.install]).toEqual(["qwen3.5:27b", "installed"]);
  });
  it("names an HTTP 500", async () => {
    const port = await stub((_q, res) => json(res, 500, {}));
    const c = first(await checkLocalReadiness(["local-qwen"], { env: env(port) }));
    expect(c.install).toBe("unknown");
    expect(c.reason).toContain("500");
  });
  it("does not follow a redirect", async () => {
    const port = await stub((_q, res) => { res.writeHead(302, { location: "/api/tags" }); res.end(); });
    seen.length = 0;
    const c = first(await checkLocalReadiness(["local-qwen"], { env: env(port) }));
    expect(c.install).toBe("unknown");
    expect(c.reason).toContain("redirect");
    expect(seen).toHaveLength(1);
  });
  it("times out a stalled header and a stalled body within the budget", async () => {
    const silent = await stub(() => {});
    const half = await stub((_q, res) => { res.writeHead(200); res.write('{"models":['); });
    for (const port of [silent, half]) {
      const t0 = Date.now();
      const c = first(await checkLocalReadiness(["local-qwen"], { env: env(port), budgetMs: 200 }));
      expect(c.install).toBe("unknown");
      expect(c.reason).toContain("timed out");
      expect(Date.now() - t0).toBeLessThan(2000);
    }
  }, 5000);
  it("reports cancellation", async () => {
    const port = await stub(() => {});
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t0 = Date.now();
    const c = first(await checkLocalReadiness(["local-qwen"], { env: env(port), signal: ac.signal }));
    expect(c.reason).toContain("cancelled");
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it("defaults the budget to the named 10 s bound", () => { expect(OLLAMA_VERIFY_TIMEOUT_MS).toBe(10_000); });
  it("rejects an unparseable host before any request", async () => {
    seen.length = 0;
    await expect(checkLocalReadiness(["local-qwen"], { env: { PATH: withCli, OLLAMA_HOST: "ftp://x" } })).rejects.toThrow(/^OLLAMA_HOST is not a valid Ollama address/);
    expect(seen).toEqual([]);
  });
  it("guards the default endpoint under vitest", async () => {
    await expect(checkLocalReadiness(["local-qwen"], { env: {} })).rejects.toThrow("without a stub endpoint");
    await expect(checkLocalReadiness(["local-qwen"], { env: {}, privateEndpoint: { host: "127.0.0.1", port: 11434 } })).rejects.toThrow("without a stub endpoint");
  });
  it("formats the line", () => {
    expect(localCheckLine({ memberId: "local-qwen", tag: "qwen3.5:27b", private: false, endpoint: "x", daemon: "reachable", install: "missing", ready: false, reason: "r" })).toBe("local-qwen qwen3.5:27b missing: r");
  });
});

describe("ollama readiness (private)", () => {
  const ep = (port: number) => ({ host: "127.0.0.1" as const, port });
  const priv = (show: Handler, status: unknown = { cloud: { disabled: true } }) =>
    stub((req, res, body) => (req.url === "/api/status" ? json(res, 200, status) : show(req, res, body)));
  const ok: Handler = (_q, res) => json(res, 200, { details: {} });
  const ids = ["local-qwen", "local-deepseek", "local-gemma"];

  it("checks all three pins over status and show, ignoring COUNCIL_LOCAL_MODEL and the CLI", async () => {
    const bodies: string[] = [];
    const port = await priv((_q, res, b) => { bodies.push(b); ok(_q, res, b); });
    seen.length = 0;
    const cs = await checkLocalReadiness(ids, { privateEndpoint: ep(port), env: { PATH: withoutCli, COUNCIL_LOCAL_MODEL: "other" } });
    expect(cs.map((c) => [c.install, c.ready])).toEqual([["installed", true], ["installed", true], ["installed", true]]);
    expect(seen).toEqual(["GET /api/status", "POST /api/show", "POST /api/show", "POST /api/show"]);
    expect(bodies.map((b) => JSON.parse(b).model)).toEqual(ALL);
  });
  it("is not ready when cloud is enabled, sending no show", async () => {
    const port = await priv(ok, { cloud: { disabled: false } });
    seen.length = 0;
    const cs = await checkLocalReadiness(ids, { privateEndpoint: ep(port) });
    expect(cs.every((c) => !c.ready && c.install === "unknown" && c.reason!.includes("Ollama cloud is not disabled"))).toBe(true);
    expect(seen).toEqual(["GET /api/status"]);
  });
  it("is not ready for a remote alias", async () => {
    for (const body of [{ remote_host: "x" }, { remote_model: "x" }]) {
      const port = await priv((_q, res) => json(res, 200, body));
      const c = first(await checkLocalReadiness(["local-qwen"], { privateEndpoint: ep(port) }));
      expect(c.ready).toBe(false);
      expect(c.reason).toContain("is not a local model");
    }
  });
  it("reports a null, scalar, array or metadata-free /api/show body as unknown", async () => {
    for (const body of [null, 1, "x", [], [{ details: {} }], {}]) {
      const port = await priv((_q, res) => json(res, 200, body));
      expect(first(await checkLocalReadiness(["local-qwen"], { privateEndpoint: ep(port) })), JSON.stringify(body)).toMatchObject({ install: "unknown", ready: false });
    }
  });
  it("a slow /api/show is not an unreachable daemon: /api/status had just answered", async () => {
    const port = await priv(() => {}); // never answers
    expect(first(await checkLocalReadiness(["local-qwen"], { privateEndpoint: ep(port), budgetMs: 200 }))).toMatchObject({ daemon: "reachable", install: "unknown", ready: false, reason: expect.stringContaining("timed out") });
  });
  it("the run verifier stops at the first failed pin; diagnostics still check every pin", async () => {
    const show: Handler = (_q, res, b) => { if (JSON.parse(b).model === "qwen3.5:27b") json(res, 404, {}); };
    const port = await priv(show);
    seen.length = 0;
    const t0 = Date.now();
    await expect(verifyLocalOllama(ep(port), ALL, new AbortController().signal, 3000)).rejects.toThrow("not installed");
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(seen).toEqual(["GET /api/status", "POST /api/show"]);
    const p2 = await priv((_q, res, b) => (JSON.parse(b).model === "qwen3.5:27b" ? json(res, 404, {}) : ok(_q, res, b)));
    const cs = await checkLocalReadiness(ids, { privateEndpoint: ep(p2) });
    expect(cs.map((c) => c.install)).toEqual(["missing", "installed", "installed"]);
  }, 5000);
  it("reports a 404 as missing", async () => {
    const port = await priv((_q, res) => json(res, 404, {}));
    expect(first(await checkLocalReadiness(["local-qwen"], { privateEndpoint: ep(port) }))).toMatchObject({ install: "missing", reason: "model qwen3.5:27b is not installed" });
  });
  it("shares one budget across stalled models", async () => {
    const port = await priv(() => {});
    const t0 = Date.now();
    const cs = await checkLocalReadiness(ids, { privateEndpoint: ep(port), budgetMs: 300 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(cs.every((c) => !c.ready)).toBe(true);
  }, 5000);
  it("never gets a non-loopback endpoint", () => {
    expect(() => parseOllamaHost("http://10.0.0.5")).toThrow();
  });
});
