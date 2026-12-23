import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { guardRealEndpoint, localOnlyRoster, parseOllamaHost, parseOllamaCliHost, verifyLocalOllama, OllamaEndpoint } from "../src/adapters/ollama-http.js";
import { OLLAMA_VERIFY_TIMEOUT_MS } from "../src/config.js";
import { runMember } from "../src/member-run.js";

interface Fixture { ep: OllamaEndpoint; reqs: Array<{ method?: string; url?: string; body: string }>; close(): Promise<void> }
type Over = { status?: unknown; show?: (tag: string) => { code: number; body?: unknown }; statusRedirect?: boolean };
const servers: Server[] = [];

async function fixture(over: Over = {}): Promise<Fixture> {
  const reqs: Fixture["reqs"] = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      reqs.push({ method: req.method, url: req.url, body });
      const json = (code: number, v: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
      if (req.url === "/api/status") {
        if (over.statusRedirect) { res.writeHead(302, { location: "/api/status" }); return res.end(); }
        return json(200, over.status ?? { cloud: { disabled: true } });
      }
      if (req.url === "/api/show") {
        const r = over.show?.(JSON.parse(body).model) ?? { code: 200, body: { details: {} } };
        return json(r.code, r.body ?? {});
      }
      if (req.url === "/api/generate") {
        res.writeHead(200);
        res.write(JSON.stringify({ response: "hel" }) + "\n");
        res.end(JSON.stringify({ response: "lo", done: true }) + "\n");
        return;
      }
      json(404, {});
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  servers.push(srv);
  return { ep: { host: "127.0.0.1", port: (srv.address() as AddressInfo).port }, reqs, close: () => new Promise((r) => srv.close(() => r())) };
}
afterEach(async () => { for (const s of servers.splice(0)) s.close(); });
const sig = () => new AbortController().signal;
const generates = (f: Fixture) => f.reqs.filter((r) => r.url === "/api/generate").length;

describe("parseOllamaHost", () => {
  it("defaults and normalises loopback", () => {
    expect(parseOllamaHost(undefined)).toEqual({ host: "127.0.0.1", port: 11434 });
    expect(parseOllamaHost("")).toEqual({ host: "127.0.0.1", port: 11434 });
    expect(parseOllamaHost("http://localhost:5000")).toEqual({ host: "127.0.0.1", port: 5000 });
    expect(parseOllamaHost("http://[::1]:5000")).toEqual({ host: "127.0.0.1", port: 5000 });
  });
  it("rejects everything else, naming the setting but never echoing its value", () => {
    for (const v of ["http://10.0.0.5:11434", "https://127.0.0.1", "http://ollama.example:11434", "127.0.0.1:11434", "http://u:S3cretPW@127.0.0.1", "http://127.0.0.1/x", "http://127.0.0.1?a=1"]) {
      expect(() => parseOllamaHost(v)).toThrow("OLLAMA_HOST must be a plain http:// loopback address");
      expect(() => parseOllamaHost(v)).not.toThrow(v);
    }
  });
});

describe("verifyLocalOllama", () => {
  it("rejects with the cloud hint, a remote model, a missing tag and a redirect, never generating", async () => {
    const cases: Array<[Over, string]> = [
      [{ status: { cloud: { disabled: false } } }, "disable Ollama cloud"],
      [{ show: () => ({ code: 200, body: { remote_host: "https://x" } }) }, "not a local model"],
      [{ show: () => ({ code: 404 }) }, "is not installed"],
      [{ statusRedirect: true }, "redirect"],
    ];
    for (const [over, msg] of cases) {
      const f = await fixture(over);
      await expect(verifyLocalOllama(f.ep, ["qwen3.5:27b"], sig())).rejects.toThrow(msg);
      expect(generates(f)).toBe(0);
    }
  });

  it("passes on a verified fixture, then streams from /api/generate with the pinned tag", async () => {
    const f = await fixture();
    await verifyLocalOllama(f.ep, ["qwen3.5:27b"], sig());
    process.env.COUNCIL_LOCAL_MODEL = "other:1b";
    try {
      const [m] = localOnlyRoster(["local-qwen"], f.ep);
      const out: string[] = [];
      for await (const c of m.ask("hi", sig(), { jsonSchema: { type: "object" } })) out.push(c);
      expect(out).toEqual(["hel", "lo"]);
    } finally { delete process.env.COUNCIL_LOCAL_MODEL; }
    const gen = JSON.parse(f.reqs.find((r) => r.url === "/api/generate")!.body);
    expect(gen).toMatchObject({ model: "qwen3.5:27b", prompt: "hi", stream: true, think: false, format: { type: "object" } });
  });
});

/** A loopback server driven by one handler (the test owns the response timing). */
async function rawServer(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<OllamaEndpoint> {
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  servers.push(srv);
  return { host: "127.0.0.1", port: (srv.address() as AddressInfo).port };
}
const ndjson = (...recs: object[]) => recs.map((r) => JSON.stringify(r) + "\n").join("");

describe("verifyLocalOllama timeout", () => {
  it("rejects a server that never answers, or stalls mid-body, within the bound", async () => {
    const silent = await rawServer(() => { /* never responds */ });
    await expect(verifyLocalOllama(silent, ["qwen3.5:27b"], sig(), 200)).rejects.toThrow("/api/status timed out after 0.2s");
    const stalled = await rawServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("{\"cloud\":"); });
    await expect(verifyLocalOllama(stalled, ["qwen3.5:27b"], sig(), 200)).rejects.toThrow("/api/status timed out after 0.2s");
  }, 5000);

  it("defaults to the named 10 s bound", () => {
    expect(OLLAMA_VERIFY_TIMEOUT_MS).toBe(10_000);
  });
});

describe("ollama HTTP stream", () => {
  it("fails a 200 stream that ends without a done record", async () => {
    const ep = await rawServer((_req, res) => { res.writeHead(200); res.end(ndjson({ response: "half an ans" })); });
    const [m] = localOnlyRoster(["local-qwen"], ep);
    const out: string[] = [];
    await expect((async () => { for await (const c of m.ask("hi", sig())) out.push(c); })()).rejects.toThrow(/without a done record/);
  });

  it("thinking records keep the call alive past the first-output grace, and their text never leaks", async () => {
    const ep = await rawServer((_req, res) => {
      res.writeHead(200);
      let n = 0;
      const t = setInterval(() => {
        if (++n <= 8) { res.write(ndjson({ response: "", thinking: "SECRET-THOUGHT", done: false })); return; }
        clearInterval(t);
        res.end(ndjson({ response: "answer", done: false }, { response: "", done: true }));
      }, 100);
    });
    const [m] = localOnlyRoster(["local-qwen"], ep);
    // 8 thinking records span ~800 ms, twice the 400 ms grace; each gap is a quarter of the idle window, so load can't trip it.
    const text = await runMember(m, "hi", { firstOutputGraceMs: 400, idleMs: 400, hardCeilingMs: 5000 });
    expect(text).toBe("answer");
    expect(text).not.toContain("SECRET");
  }, 5000);
});

it("a unit test cannot reach the real daemon through any loopback name", () => {
  for (const h of ["127.0.0.1", "localhost", "::1"]) expect(() => guardRealEndpoint(h, 11434)).toThrow("real Ollama");
  expect(() => guardRealEndpoint("::1", 11500)).not.toThrow();
});

describe("parseOllamaCliHost", () => {
  it("follows Ollama's host rules", () => {
    const url = (v: string | undefined) => parseOllamaCliHost(v).url;
    expect(url(undefined)).toBe("http://127.0.0.1:11434");
    expect(url("")).toBe("http://127.0.0.1:11434");
    expect(url("127.0.0.1:11500")).toBe("http://127.0.0.1:11500");
    expect(url("localhost")).toBe("http://localhost:11434");
    expect(url("0.0.0.0")).toBe("http://127.0.0.1:11434");
    expect(url("0.0.0.0:11500")).toBe("http://127.0.0.1:11500");
    expect(url("http://ollama.lan")).toBe("http://ollama.lan:80");
    expect(url("http://ollama.lan:8080")).toBe("http://ollama.lan:8080");
    expect(url("https://ollama.example")).toBe("https://ollama.example:443");
    expect(url("https://ollama.example:8443/")).toBe("https://ollama.example:8443");
    expect(parseOllamaCliHost("[::1]:11434")).toMatchObject({ host: "::1", port: 11434, protocol: "http" });
  });
  it("throws naming the setting and the valid formats, never the value", () => {
    for (const v of ["ftp://x", "127.0.0.1:abc", "127.0.0.1:70000", "http://user:S3cretPW@127.0.0.1:11434"]) {
      let msg = "";
      try { parseOllamaCliHost(v); } catch (e) { msg = (e as Error).message; }
      expect(msg).toBe("OLLAMA_HOST is not a valid Ollama address (use host, host:port, http://host[:port] or https://host[:port])");
    }
  });
  it("leaves the private parser strict", () => {
    for (const v of ["http://10.0.0.5:11434", "https://localhost"]) expect(() => parseOllamaHost(v)).toThrow("OLLAMA_HOST must be");
  });
});
