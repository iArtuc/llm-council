import { describe, it, expect } from "vitest";
import { MEMBER_REGISTRY, memberCatalog, localModelTag } from "../src/registry.js";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { ALL_MEMBERS, buildRoster } from "../src/adapters/index.js";

describe("member registry", () => {
  it("catalog lists every registry entry with id + name", () => {
    const cat = memberCatalog();
    expect(cat.map((m) => m.id).sort()).toEqual(Object.keys(MEMBER_REGISTRY).sort());
    for (const m of cat) expect(typeof m.name).toBe("string");
  });
  it("ALL_MEMBERS derives from the registry", () => {
    expect(ALL_MEMBERS.sort()).toEqual(Object.keys(MEMBER_REGISTRY).sort());
  });
  it("buildRoster builds adapters via the registry and rejects unknown ids", () => {
    const roster = buildRoster(["claude", "codex"], "high");
    expect(roster.map((m) => m.id)).toEqual(["claude", "codex"]);
    expect(() => buildRoster(["nope"])).toThrow(/unknown member/);
  });
  it("buildRoster takes an optional member cwd", () => {
    expect(buildRoster(["claude"], "low", "/x").map((m) => m.id)).toEqual(["claude"]);
    expect(buildRoster(["claude"], "low").map((m) => m.id)).toEqual(["claude"]);
  });
  it("registers three local Ollama members sharing one concurrency group", () => {
    const [qwen, deepseek, gemma] = buildRoster(["local-qwen", "local-deepseek", "local-gemma"]);
    expect(qwen.concurrencyGroup).toBe("ollama");
    expect(deepseek.concurrencyGroup).toBe("ollama");
    expect(gemma.concurrencyGroup).toBe("ollama");
    // DeepSeek-R1 is a reasoning model; the others are not.
    expect(deepseek.reasoning).toBe(true);
    expect(qwen.reasoning).toBe(false);
  });
});

describe("localModelTag", () => {
  it("resolves the tag per id, honouring COUNCIL_LOCAL_MODEL for qwen only", () => {
    expect(localModelTag("local-qwen", {})).toBe("qwen3.5:27b");
    expect(localModelTag("local-qwen", { COUNCIL_LOCAL_MODEL: "qwen3:8b" })).toBe("qwen3:8b");
    expect(localModelTag("local-deepseek", { COUNCIL_LOCAL_MODEL: "x" })).toBe("deepseek-r1:32b");
    expect(localModelTag("local-gemma", {})).toBe("gemma4:26b");
    expect(localModelTag("claude", {})).toBeUndefined();
  });
  it("reads COUNCIL_LOCAL_MODEL at roster build, not import", async () => {
    process.env.COUNCIL_LOCAL_MODEL = "qwen3:8b";
    try { expect(await askedModel("local-qwen")).toBe("qwen3:8b"); } finally { delete process.env.COUNCIL_LOCAL_MODEL; }
  });
  it("treats an empty COUNCIL_LOCAL_MODEL as unset in the tag and the adapter", async () => {
    expect(localModelTag("local-qwen", { COUNCIL_LOCAL_MODEL: "" })).toBe("qwen3.5:27b");
    process.env.COUNCIL_LOCAL_MODEL = "";
    try { expect(await askedModel("local-qwen")).toBe("qwen3.5:27b"); } finally { delete process.env.COUNCIL_LOCAL_MODEL; }
  });
  it("each local adapter runs the localModelTag model", async () => {
    for (const id of ["local-qwen", "local-deepseek", "local-gemma"]) expect(await askedModel(id)).toBe(localModelTag(id));
  });
});

/** The model a freshly built local member asks a stub Ollama for. */
async function askedModel(id: string): Promise<string> {
  let model = "";
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { model = JSON.parse(b).model; res.end(JSON.stringify({ response: "ok", done: true }) + "\n"); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  process.env.OLLAMA_HOST = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    for await (const _ of MEMBER_REGISTRY[id].makeAdapter().ask("hi", new AbortController().signal)) { /* drain */ }
    return model;
  } finally { delete process.env.OLLAMA_HOST; srv.close(); }
}
