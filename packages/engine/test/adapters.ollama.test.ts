import { describe, it, expect, afterEach } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRoster } from "../src/adapters/index.js";
import { ollamaHttpAdapter, OLLAMA_GROUP } from "../src/adapters/ollama-http.js";
import { runMember } from "../src/member-run.js";
import { parseRanking } from "../src/ranking.js";
import { validateRecheckReply } from "../src/recheck.js";
import type { MemberUsage } from "../src/types.js";

const recorded = (f: string) => readFileSync(join(__dirname, "fixtures", "recorded", f), "utf8");
const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); delete process.env.OLLAMA_HOST; });

/** A stub Ollama that replays `stream` from /api/generate and records each request body. */
async function stub(stream: string, base = ""): Promise<{ url: string; bodies: any[]; paths: string[] }> {
  const bodies: any[] = [];
  const paths: string[] = [];
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      paths.push(req.url ?? "");
      if (req.url !== `${base}/api/generate`) { res.writeHead(404); return res.end(); }
      bodies.push(JSON.parse(b));
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(stream);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  servers.push(srv);
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}${base}`, bodies, paths };
}
const sig = () => new AbortController().signal;
const T = { hardCeilingMs: 10_000 };

describe("ordinary local members (Ollama HTTP API)", () => {
  it("every local id builds an HTTP member in the shared ollama group", () => {
    for (const m of buildRoster(["local-qwen", "local-gemma", "local-deepseek"])) {
      expect(m.concurrencyGroup).toBe(OLLAMA_GROUP);
      expect(m.reportsSpawn).toBe(true);
    }
    expect(buildRoster(["local-deepseek"])[0].reasoning).toBe(true);
    expect(buildRoster(["local-qwen"])[0].reasoning).toBe(false);
  });

  it("a recorded thinking stream yields only the answer, never the reasoning", async () => {
    const s = await stub(recorded("ollama-gemma4-think-stream.ndjson"));
    process.env.OLLAMA_HOST = s.url;
    const [m] = buildRoster(["local-gemma"]);
    const out = await runMember(m, "q", T, undefined, sig());
    expect(out.trim()).toBe('{"ok":true}');
    expect(out).not.toMatch(/user|Thinking/);
  });

  it("turns thinking off for ordinary models, asks reasoning models for separate thinking, and sends the real schema as format", async () => {
    const done = JSON.stringify({ response: "{}", done: true }) + "\n";
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    for (const [id, think] of [["local-qwen", false], ["local-deepseek", true]] as const) {
      const s = await stub(done);
      process.env.OLLAMA_HOST = s.url;
      const [m] = buildRoster([id]);
      await runMember(m, "q", T, undefined, sig(), { jsonSchema: schema });
      await runMember(m, "q", T, undefined, sig());
      expect(s.bodies[0].think).toBe(think);
      expect(s.bodies[0].format).toEqual(schema);
      expect(s.bodies[1].format).toBeUndefined();
      expect(s.bodies[0].prompt).toBe("q");
      expect(s.bodies[0].stream).toBe(true);
    }
  });

  it("follows OLLAMA_HOST's base path and reports Ollama's token counts", async () => {
    const s = await stub(JSON.stringify({ response: "hi", done: true, prompt_eval_count: 24, eval_count: 67 }) + "\n", "/base");
    process.env.OLLAMA_HOST = s.url;
    const [m] = buildRoster(["local-qwen"]);
    let usage: MemberUsage = {};
    expect(await runMember(m, "q", T, undefined, sig(), { onUsage: (u) => (usage = u) })).toBe("hi");
    expect(s.paths).toEqual(["/base/api/generate"]);
    expect(usage).toEqual({ inputTokens: 24, outputTokens: 67 });
  });

  it("an invalid OLLAMA_HOST fails the call, not the roster build", async () => {
    process.env.OLLAMA_HOST = "ftp://nope";
    const [m] = buildRoster(["local-qwen"]);
    await expect(runMember(m, "q", T, undefined, sig())).rejects.toThrow("OLLAMA_HOST is not a valid Ollama address");
  });

  it("refuses to generate on the real default daemon inside a unit test", async () => {
    delete process.env.OLLAMA_HOST; // the default endpoint, whatever the developer's shell sets
    const [m] = buildRoster(["local-qwen"]);
    await expect(runMember(m, "q", T, undefined, sig())).rejects.toThrow("test reached the real Ollama");
  });

  it("keeps the private path's pinned loopback endpoint working", async () => {
    const s = await stub(JSON.stringify({ response: "ok", done: true }) + "\n");
    const port = Number(new URL(s.url).port);
    const m = ollamaHttpAdapter("local-qwen", { model: "qwen3.5:27b", name: "q" }, { host: "127.0.0.1", port });
    expect(await runMember(m, "q", T, undefined, sig())).toBe("ok");
    expect(s.bodies[0].model).toBe("qwen3.5:27b");
  });
});

describe("recorded `ollama run` output (why local members left the CLI)", () => {
  // Ollama 0.40 prints the reasoning on stdout before the answer, with braces of its own.
  const stdout = recorded("ollama-run-gemma4-format-json.stdout.txt");
  it("is not parseable as a recheck reply or a ballot", () => {
    expect(stdout).toContain("...done thinking.");
    expect(validateRecheckReply(stdout, [])).toEqual({ error: "reply is not valid JSON" });
    expect(() => parseRanking("local-gemma", stdout, { A: "x" })).toThrow("ranking is not valid JSON");
  });
});
