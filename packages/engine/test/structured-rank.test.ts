import { describe, it, expect, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import * as spawnMod from "../src/adapters/spawn.js";
import { claudeAdapter, parseClaudeResult } from "../src/adapters/claude.js";
import { codexAdapter } from "../src/adapters/codex.js";
import { antigravityAdapter } from "../src/adapters/antigravity.js";
import { parseRanking, rankingSchema } from "../src/ranking.js";
import { runCouncil } from "../src/council.js";
import { AskOptions, CouncilEvent, CouncilMember, MemberError } from "../src/types.js";

const SCHEMA = rankingSchema(["A", "B"]);

function spawnArgs(member: CouncilMember, opts?: AskOptions, stdout = "") {
  const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () { if (stdout) yield stdout; })());
  const it = member.ask("hello", new AbortController().signal, opts)[Symbol.asyncIterator]();
  const done = it.next(); // generator adapters only spawn once iterated
  return done.then((first) => {
    const call = spy.mock.calls[0];
    spy.mockRestore();
    return { args: call[2] as string[], input: call[4] as string | undefined, first: first.value as string | undefined };
  });
}

describe("rankingSchema", () => {
  it("pins the ranking to the ballot's labels and requires a critique per label", () => {
    expect(SCHEMA).toEqual({
      type: "object",
      properties: {
        ranking: { type: "array", items: { type: "string", enum: ["A", "B"] } },
        critiques: {
          type: "object",
          properties: { A: { type: "string" }, B: { type: "string" } },
          required: ["A", "B"],
          additionalProperties: false,
        },
      },
      required: ["ranking", "critiques"],
      additionalProperties: false,
    });
  });
});

describe("structured-output adapter flags", () => {
  it("claude: --json-schema with a json envelope, returning structured_output as JSON text", async () => {
    const envelope = JSON.stringify({ type: "result", is_error: false, result: "", structured_output: { ranking: ["B", "A"], critiques: { A: "a", B: "b" } } });
    const { args, first } = await spawnArgs(claudeAdapter(), { jsonSchema: SCHEMA }, envelope);
    expect(args).toEqual(expect.arrayContaining(["--output-format", "json", "--json-schema", JSON.stringify(SCHEMA)]));
    expect(JSON.parse(first!)).toEqual({ ranking: ["B", "A"], critiques: { A: "a", B: "b" } });
  });

  it("codex: --output-schema points at a per-call schema file, removed when the call ends", async () => {
    const seen: Array<{ args: string[]; body: unknown }> = [];
    let fail = false;
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation((_id, _cmd, args) => (async function* () {
      seen.push({ args, body: JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1], "utf8")) });
      if (fail) throw new MemberError("codex", "exit", "exit 1");
      yield "ok";
    })());
    const drain = async () => { for await (const _ of codexAdapter().ask("hello", new AbortController().signal, { jsonSchema: SCHEMA })) {/* drain */} };
    try {
      await drain();
      fail = true;
      await expect(drain()).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    const { args, body } = seen[0];
    const i = args.indexOf("--output-schema");
    expect(i).toBeGreaterThan(0);
    expect(args.indexOf("-")).toBeGreaterThan(i); // flags precede the stdin-prompt positional
    expect(body).toEqual(SCHEMA);
    // Success and failure alike leave no temp dir behind.
    for (const s of seen) expect(existsSync(dirname(s.args[s.args.indexOf("--output-schema") + 1]))).toBe(false);
  });

  it("agy: --json-schema takes the schema inline and needs --output-format json", async () => {
    // agy 1.6.1 refuses --json-schema without a json output format (exits at once).
    const { args } = await spawnArgs(antigravityAdapter(), { jsonSchema: SCHEMA });
    expect(args).toEqual(["-p", "hello", "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA)]);
  });

  it("agy: a schema call yields structured_output from the recorded envelope and reports tokens", async () => {
    const env = readFileSync(new URL("./fixtures/recorded/agy-json-schema-envelope.json", import.meta.url), "utf8");
    const usage: unknown[] = [];
    const { first } = await spawnArgs(antigravityAdapter(), { jsonSchema: SCHEMA, onUsage: (u) => usage.push(u) }, env);
    expect(JSON.parse(first!)).toEqual(JSON.parse(env).structured_output);
    expect(usage).toEqual([{ inputTokens: 26467, outputTokens: 210 }]);
  });

  it("agy: a non-SUCCESS envelope fails the call", async () => {
    const env = JSON.stringify({ status: "ERROR", response: "quota exhausted" });
    await expect(spawnArgs(antigravityAdapter(), { jsonSchema: SCHEMA }, env)).rejects.toThrow(/quota exhausted/);
  });

  it("agy: bare schema JSON is the answer, not an error envelope", async () => {
    const bare = JSON.stringify({ results: [{ id: 1 }] });
    expect((await spawnArgs(antigravityAdapter(), { jsonSchema: SCHEMA }, bare)).first).toBe(bare);
  });

  it("agy: a nonzero exit keeps the envelope's reason and tokens", async () => {
    const env = JSON.stringify({ status: "ERROR", response: "quota exhausted", usage: { input_tokens: 7, output_tokens: 1 } });
    const usage: unknown[] = [];
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () { yield env; throw new MemberError("gemini", "exit", "exit 1"); })());
    const it = antigravityAdapter().ask("q", new AbortController().signal, { jsonSchema: SCHEMA, onUsage: (u) => usage.push(u) })[Symbol.asyncIterator]();
    await expect(it.next()).rejects.toThrow(/exit 1: .*quota exhausted/);
    spy.mockRestore();
    expect(usage).toEqual([{ inputTokens: 7, outputTokens: 1 }]);
  });

  it("no schema adds no structured-output flags", async () => {
    expect((await spawnArgs(claudeAdapter())).args).toEqual(["-p", "--output-format", "json", "--no-session-persistence"]);
    expect((await spawnArgs(codexAdapter())).args).toEqual(["exec", "--skip-git-repo-check", "--json", "--ephemeral", "-"]);
    expect((await spawnArgs(antigravityAdapter())).args).toEqual(["-p", "hello"]);
  });
});

describe("recorded CLI ballots (2026-12-22) parse end to end", () => {
  const cases: Array<[string, CouncilMember, string, { inputTokens: number; outputTokens: number }]> = [
    ["claude", claudeAdapter(), "claude-json-schema-envelope.json", { inputTokens: 20613, outputTokens: 109 }],
    ["codex", codexAdapter(), "codex-output-schema.jsonl", { inputTokens: 12303, outputTokens: 39 }],
    ["agy", antigravityAdapter(), "agy-json-schema-envelope.json", { inputTokens: 26467, outputTokens: 210 }],
  ];
  it.each(cases)("%s", async (_name, member, file, tokens) => {
    const stdout = readFileSync(new URL(`./fixtures/recorded/${file}`, import.meta.url), "utf8");
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () { yield stdout; })());
    const usage: unknown[] = [];
    let raw = "";
    try {
      for await (const c of member.ask("q", new AbortController().signal, { jsonSchema: SCHEMA, onUsage: (u) => usage.push(u) })) raw += c;
    } finally { spy.mockRestore(); }
    expect(parseRanking(member.id, raw, { A: "x", B: "y" }).order).toEqual(["x", "y"]);
    expect(usage).toEqual([expect.objectContaining(tokens)]);
  });
});

describe("prompt transport", () => {
  // Local members send the prompt in an HTTP body (adapters.ollama.test.ts).
  it("claude and codex get the prompt on stdin, never in argv", async () => {
    for (const m of [claudeAdapter(), codexAdapter()]) {
      const { args, input } = await spawnArgs(m);
      expect(input).toBe("hello");
      expect(args).not.toContain("hello");
    }
  });

  it("agy keeps the prompt in argv (its stdin mode is undocumented stream-json)", async () => {
    const { args, input } = await spawnArgs(antigravityAdapter());
    expect(args).toEqual(["-p", "hello"]);
    expect(input).toBeUndefined();
  });
});

describe("parseClaudeResult", () => {
  it("falls back to result text when there is no structured_output", () => {
    expect(parseClaudeResult(JSON.stringify({ type: "result", is_error: false, result: "plain" }))).toBe("plain");
  });
  it("takes the last result message from a verbose (array) envelope", () => {
    const arr = [{ type: "system" }, { type: "result", is_error: false, result: "", structured_output: { ranking: [] } }];
    expect(parseClaudeResult(JSON.stringify(arr))).toBe('{"ranking":[]}');
  });
  it("throws a MemberError(exit) when the CLI reports an error", () => {
    expect(() => parseClaudeResult(JSON.stringify({ type: "result", is_error: true, subtype: "error_max_structured_output_retries" })))
      .toThrow(MemberError);
  });
  it("passes non-JSON stdout through untouched (the tolerant ranking parser takes over)", () => {
    expect(parseClaudeResult('```json\n{"ranking":["A"]}\n```')).toBe('```json\n{"ranking":["A"]}\n```');
  });
});

describe("rank stage uses structured output", () => {
  function member(id: string, onAsk: (prompt: string, opts?: AskOptions) => string): CouncilMember {
    return {
      id, name: id,
      async *ask(prompt, _signal, opts) { yield onAsk(prompt, opts); },
    };
  }
  const ballot = (prompt: string) => {
    const labels = [...prompt.matchAll(/### Response ([A-Z])/g)].map((m) => m[1]);
    return JSON.stringify({ ranking: labels, critiques: Object.fromEntries(labels.map((l) => [l, "ok"])) });
  };
  const isRank = (p: string) => p.includes("### Response");

  it("passes a schema only on rank calls, built from that reviewer's labels", async () => {
    const seen: Array<{ rank: boolean; schema?: Record<string, unknown> }> = [];
    const mk = (id: string) => member(id, (p, o) => { seen.push({ rank: isRank(p), schema: o?.jsonSchema }); return isRank(p) ? ballot(p) : `answer ${id}`; });
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({ question: "q", members: [mk("a"), mk("b"), mk("c")], rounds: 0, chairman: { mode: "fixed", id: "a" }, timeoutMs: 1000 })) events.push(e);
    expect(events.find((e) => e.type === "rankings")).toBeTruthy();
    expect(seen.filter((s) => !s.rank).every((s) => s.schema === undefined)).toBe(true);
    const rankSchemas = seen.filter((s) => s.rank).map((s) => s.schema);
    expect(rankSchemas).toHaveLength(3);
    for (const s of rankSchemas) expect(s).toEqual(rankingSchema(["A", "B"]));
  });

  it("a CLI failure on the structured attempt retries once with the plain prompt and no schema", async () => {
    const rankCalls: Array<boolean> = [];
    const flaky = member("c", (p, o) => {
      if (!isRank(p)) return "answer c";
      rankCalls.push(!!o?.jsonSchema);
      if (o?.jsonSchema) throw new MemberError("c", "exit", "structured output unsupported");
      return ballot(p);
    });
    const ok = (id: string) => member(id, (p) => (isRank(p) ? ballot(p) : `answer ${id}`));
    const events: CouncilEvent[] = [];
    for await (const e of runCouncil({ question: "q", members: [ok("a"), ok("b"), flaky], rounds: 0, chairman: { mode: "fixed", id: "a" }, timeoutMs: 1000 })) events.push(e);
    expect(rankCalls).toEqual([true, false]);
    const r = events.find((e) => e.type === "rankings") as Extract<CouncilEvent, { type: "rankings" }>;
    expect(r.ballots.map((b) => b.reviewer)).toEqual(["a", "b", "c"]);
  });

  it("a parse failure still gets the repair prompt, without a schema", async () => {
    const calls: Array<{ repair: boolean; schema: boolean }> = [];
    const sloppy = member("c", (p, o) => {
      if (!isRank(p) && !p.includes("REJECTED")) return "answer c";
      calls.push({ repair: p.includes("REJECTED"), schema: !!o?.jsonSchema });
      return calls.length === 1 ? "not json" : JSON.stringify({ ranking: ["A", "B"], critiques: {} });
    });
    const ok = (id: string) => member(id, (p) => (isRank(p) ? ballot(p) : `answer ${id}`));
    for await (const _ of runCouncil({ question: "q", members: [ok("a"), ok("b"), sloppy], rounds: 0, chairman: { mode: "fixed", id: "a" }, timeoutMs: 1000, shuffle: (x) => x })) { /* drain */ }
    expect(calls).toEqual([{ repair: false, schema: true }, { repair: true, schema: false }]);
  });

  it("a failed structured attempt's usage is added to the retry's", async () => {
    const flaky = member("c", (p, o) => {
      if (!isRank(p)) return "answer c";
      o?.onUsage?.({ inputTokens: o.jsonSchema ? 100 : 10, costUsd: o.jsonSchema ? 0.5 : 0.1 });
      if (o?.jsonSchema) throw new MemberError("c", "exit", "claude error: error_max_structured_output_retries");
      return ballot(p);
    });
    const ok = (id: string) => member(id, (p) => (isRank(p) ? ballot(p) : `answer ${id}`));
    let usage: any[] = [];
    for await (const e of runCouncil({ question: "q", members: [ok("a"), ok("b"), flaky], rounds: 0, chairman: { mode: "fixed", id: "a" }, timeoutMs: 1000 })) {
      if (e.type === "done") usage = e.transcript.usage ?? [];
    }
    expect(usage.find((u) => u.stage === "rank" && u.memberId === "c")).toMatchObject({ ok: true, inputTokens: 110, costUsd: 0.6 });
  });
});
