import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.js";
import { missingReadiness, readyReadiness } from "./helpers/readiness.js";

// No member CLI may be reachable: a request that slips past validation must fail preflight, never spend.
const realPath = process.env.PATH;
beforeAll(() => { process.env.PATH = "/nonexistent"; });
afterAll(() => { process.env.PATH = realPath; });

describe("web app", () => {
  it("GET /members returns the catalog", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    const res = await app.inject({ method: "GET", url: "/members" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body.map((m: any) => m.id)).toContain("claude");
    await app.close();
  });

  it("answers only loopback host names, so a rebound DNS name cannot start or read a run", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    for (const host of ["evil.example:4000", "evil.example", "localhost.evil.example:4000", "10.0.0.5:4000"]) {
      for (const [method, url] of [["GET", "/"], ["GET", "/members"], ["POST", "/run"], ["GET", "/events/x"]] as const) {
        const res = await app.inject({ method, url, headers: { host }, ...(method === "POST" ? { payload: { question: "hi", members: ["claude"] } } : {}) });
        expect(res.statusCode, `${host} ${url}`).toBe(403);
      }
    }
    for (const host of ["localhost:4000", "127.0.0.1:4000", "[::1]:4000", "localhost", "LOCALHOST:4000"]) {
      expect((await app.inject({ method: "GET", url: "/members", headers: { host } })).statusCode, host).toBe(200);
    }
    await app.close();
  });

  it("POST /run with no members → 400 INVALID_INPUT", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    const res = await app.inject({ method: "POST", url: "/run", payload: { question: "hi", members: [] } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "INVALID_INPUT", error: "select at least 1 member" });
    await app.close();
  });

  it("POST /run with a non-array members → 400, not 500", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    const res = await app.inject({ method: "POST", url: "/run", payload: { question: "hi", members: "claude,codex" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/members/i);
    await app.close();
  });

  it("POST /run with an unknown member → 400", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    const res = await app.inject({ method: "POST", url: "/run", payload: { question: "hi", members: ["claude", "nope"] } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/unknown member/i);
    await app.close();
  });

  it("POST /run with an unknown chairman → 400", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    for (const chairman of ["nope", 42]) {
      const res = await app.inject({ method: "POST", url: "/run", payload: { question: "hi", members: ["claude", "codex"], chairman } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/chairman/i);
    }
    await app.close();
  });

  it("GET /markdown.js serves the parser module", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    const res = await app.inject({ method: "GET", url: "/markdown.js" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/javascript/);
    expect(res.body).toContain("renderMarkdownToHtml");
    await app.close();
  });

  it("GET /usage.js serves the usage renderer", async () => {
    const app = buildApp({ policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")) });
    const res = await app.inject({ method: "GET", url: "/usage.js" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/javascript/);
    expect(res.body).toContain("renderUsageHtml");
    await app.close();
  });
});

describe("web workspace policy gate", () => {
  it("POST /run is 403 while a policy file exists; an empty or absent dir leaves validation unchanged", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "council-web-pol-"));
    const none = await buildApp({ policyHome: home }).inject({ method: "POST", url: "/run", payload: {} });
    expect(none.statusCode).toBe(400);
    const dir = join(home, ".council-workspace-policies");
    mkdirSync(dir, { mode: 0o700 });
    expect((await buildApp({ policyHome: home }).inject({ method: "POST", url: "/run", payload: {} })).statusCode).toBe(400);
    writeFileSync(join(dir, "a.json"), "{}", { mode: 0o600 });
    const res = await buildApp({ policyHome: home }).inject({ method: "POST", url: "/run", payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ code: "POLICY_REFUSED", error: "POST /run cannot verify workspace identity. Use the CLI from your workspace." });
  });
  it("an inline review artifact gets past the gate without a policy and is 403 with one", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "council-web-pol-"));
    const payload = { question: "q", mode: "review", artifact: "some text", members: ["claude", "codex"] };
    const open = await buildApp({ policyHome: home }).inject({ method: "POST", url: "/run", payload });
    expect(open.statusCode).toBe(400);
    expect(open.json().code).toBe("NO_USABLE_MEMBERS");
    const dir = join(home, ".council-workspace-policies");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "a.json"), "{}", { mode: 0o600 });
    const res = await buildApp({ policyHome: home }).inject({ method: "POST", url: "/run", payload });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("POST /run cannot verify workspace identity. Use the CLI from your workspace.");
  });
});

const okDoctor = async (ids: string[]) => ids.map((memberId) => ({ memberId, ok: true })) as any;

describe("web SSE decide sections", () => {
  it("/events carries the five decide fields of chairman_verdict and ends with a web done", async () => {
    const sections = { verdict: "Hold: x", disposition: "hold" as const, decidingConstraint: "C", evidenceThatWouldChangeIt: "E", contention: "P", dissent: "D" };
    const app = buildApp({
      policyHome: mkdtempSync(join(tmpdir(), "council-web-pol-")),
      doctor: okDoctor,
      buildRoster: (() => []) as any,
      runCouncil: (async function* () {
        yield { type: "chairman_verdict", memberId: "claude", text: "raw", sections };
        yield { type: "done", transcript: { outcome: "verdict" } };
      }) as any,
    });
    const start = await app.inject({ method: "POST", url: "/run", payload: { question: "q", members: ["claude", "codex"] } });
    const { runId } = start.json();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/events/${runId}`);
      expect(res.status).toBe(200);
      const frames = (await res.text()).split("\n\n").filter((f) => f.includes("data: ")).map((f) => JSON.parse(f.split("\n").find((l) => l.startsWith("data: "))!.slice(6)));
      expect(frames[0].sections).toEqual(sections);
      expect(frames.filter((f) => f.type === "done")).toHaveLength(1);
      expect(frames[frames.length - 1]).toMatchObject({ type: "done", status: "completed" });
    } finally {
      await app.close();
    }
  });
});

describe("web run start", () => {
  const home = () => mkdtempSync(join(tmpdir(), "council-web-pol-"));
  const payload = { question: "q", members: ["claude", "codex"] };

  it("a successful start returns a fresh web run id", async () => {
    const app = buildApp({
      policyHome: home(), doctor: okDoctor, buildRoster: (() => []) as any,
      runCouncil: (async function* () { yield { type: "done", transcript: { outcome: "verdict" } }; }) as any,
    });
    const res = await app.inject({ method: "POST", url: "/run", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json().runId).toMatch(/^run-[0-9a-f-]{36}$/);
    await app.close();
  });

  it("a doctor that throws is a 500 with a fixed message and frees capacity", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = buildApp({ policyHome: home(), doctor: async () => { throw new Error("probe exploded"); } });
    const res = await app.inject({ method: "POST", url: "/run", payload });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Could not start the council." });
    expect(err).toHaveBeenCalled();
    expect((await app.inject({ method: "POST", url: "/run", payload })).statusCode).toBe(500); // never 429
    err.mockRestore();
    await app.close();
  });

  it("GET /run-lifecycle.js serves the lifecycle module", async () => {
    const res = await buildApp({ policyHome: home() }).inject({ method: "GET", url: "/run-lifecycle.js" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/javascript/);
    expect(res.body).toContain("createRunLifecycle");
  });

  it("GET / has the status and error regions", async () => {
    const res = await buildApp({ policyHome: home() }).inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('aria-live="polite"');
    expect(res.body).toContain('id="run-error"');
  });
});

describe("web run start readiness", () => {
  const home = () => mkdtempSync(join(tmpdir(), "council-web-pol-"));
  const calls = () => ({ doctor: 0, readiness: 0, roster: 0, engine: 0, save: 0 });
  const mk = (c: ReturnType<typeof calls>, over: Record<string, unknown> = {}) => buildApp({
    policyHome: home(),
    doctor: (async (ids: string[]) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); }) as any,
    readiness: (async (ids: string[]) => { c.readiness++; return readyReadiness(ids); }) as any,
    buildRoster: ((ids: string[]) => { c.roster++; return []; }) as any,
    runCouncil: (async function* () { c.engine++; yield { type: "done", transcript: { outcome: "verdict" } }; }) as any,
    saveRun: (async () => { c.save++; return { jsonPath: "", mdPath: "" }; }) as any,
    ...over,
  });
  const post = (app: ReturnType<typeof buildApp>, members: string[]) => app.inject({ method: "POST", url: "/run", payload: { question: "q", members } });

  it("is 403 before any probe when the account has a policy", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const h = home();
    const dir = join(h, ".council-workspace-policies");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "a.json"), "{}", { mode: 0o600 });
    const c = calls();
    const res = await mk(c, { policyHome: h }).inject({ method: "POST", url: "/run", payload: { question: "q", members: ["claude"] } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ code: "POLICY_REFUSED", error: "POST /run cannot verify workspace identity. Use the CLI from your workspace." });
    expect(Object.values(c).reduce((a, b) => a + b, 0)).toBe(0);
  });
  it("starts with one ready member and reports no skips", async () => {
    const res = await post(mk(calls()), ["claude"]);
    expect(res.statusCode).toBe(200);
    expect(res.json().runId).toMatch(/^run-/);
    expect(res.json().skippedMembers).toEqual([]);
  });
  it("starts with the rest when a local member's tag is missing", async () => {
    const res = await post(mk(calls(), { readiness: missingReadiness }), ["claude", "local-qwen"]);
    expect(res.statusCode).toBe(200);
    expect(res.json().skippedMembers).toEqual([{ memberId: "local-qwen", reason: "qwen3.5:27b missing: not in /api/tags" }]);
  });
  it("is 400 NO_USABLE_MEMBERS with legacy doctor rows, and starts nothing", async () => {
    const c = calls();
    const app = mk(c, { doctor: async (ids: string[]) => ids.map((memberId) => ({ memberId, ok: false, error: "not found" })), readiness: missingReadiness });
    const res = await post(app, ["claude", "local-qwen"]);
    const reason = "qwen3.5:27b missing: not in /api/tags";
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      code: "NO_USABLE_MEMBERS", error: "No usable council members.",
      skippedMembers: [{ memberId: "claude", reason: "not found" }, { memberId: "local-qwen", reason }],
      doctor: [{ memberId: "claude", ok: false, error: "not found" }, { memberId: "local-qwen", ok: false, error: reason }],
    });
    expect(c.roster + c.engine + c.save).toBe(0);
    expect((await post(mk(calls()), ["claude"])).statusCode).toBe(200);
  });
  it("is 500 CONFIG_INVALID for a malformed OLLAMA_HOST with a local member, and hosted-only is unaffected", async () => {
    vi.stubEnv("OLLAMA_HOST", "http://[");
    try {
      const res = await post(mk(calls()), ["claude", "local-qwen"]);
      expect(res.statusCode).toBe(500);
      expect(res.json().code).toBe("CONFIG_INVALID");
      expect((await post(mk(calls()), ["claude"])).statusCode).toBe(200);
    } finally { vi.unstubAllEnvs(); }
  });
  it("is a 500 with a fixed message when readiness throws, then recovers", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = mk(calls(), { readiness: async () => { throw new Error("boom"); } });
    const res = await post(app, ["claude", "local-qwen"]);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Could not start the council." });
    expect((await post(app, ["claude"])).statusCode).toBe(200);
    err.mockRestore();
  });
  it("GET /start-view.js serves the module", async () => {
    const res = await buildApp({ policyHome: home() }).inject({ method: "GET", url: "/start-view.js" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/javascript/);
    expect(res.body).toContain("memberSelectionError");
  });
  it("GET / has the skipped-members region", async () => {
    const res = await buildApp({ policyHome: home() }).inject({ method: "GET", url: "/" });
    expect(res.body).toContain('id="skipped-members"');
  });
});
