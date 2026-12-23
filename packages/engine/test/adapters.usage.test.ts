import { describe, it, expect, vi } from "vitest";
import * as spawnMod from "../src/adapters/spawn.js";
import { claudeAdapter, parseClaudeResult } from "../src/adapters/claude.js";
import { codexAdapter, codexEvents } from "../src/adapters/codex.js";
import { runMember } from "../src/member-run.js";
import { MemberError, MemberUsage } from "../src/types.js";

async function askWith(member: ReturnType<typeof claudeAdapter>, stdout: string) {
  const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () { yield stdout; })());
  const usage: MemberUsage[] = [];
  let text = "";
  try {
    for await (const c of member.ask("hello", new AbortController().signal, { onUsage: (u) => usage.push(u) })) text += c;
    return { text, usage, args: spy.mock.calls[0][2] as string[] };
  } finally {
    spy.mockRestore();
  }
}

/** Drive codexEvents over one stdout chunk, optionally ending in a nonzero exit. */
async function runCodex(stdout: string, exitAfter = false) {
  const usage: MemberUsage[] = [];
  let text = "";
  const src = (async function* () { yield stdout; if (exitAfter) throw new MemberError("codex", "exit", "exit 1", ""); })();
  try {
    for await (const c of codexEvents(src, (u) => usage.push(u))) text += c;
    return { text, usage, error: undefined as MemberError | undefined };
  } catch (e) {
    return { text, usage, error: e as MemberError };
  }
}

describe("claude usage", () => {
  it("always reads the json envelope: answer from result, tokens + cost from usage", async () => {
    const env = JSON.stringify({
      type: "result", is_error: false, result: "the answer", total_cost_usd: 0.12,
      usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 50 },
    });
    const { text, usage, args } = await askWith(claudeAdapter(), env);
    expect(args).toEqual(expect.arrayContaining(["--output-format", "json"]));
    expect(args).not.toContain("--json-schema");
    expect(text).toBe("the answer");
    expect(usage).toEqual([{ inputTokens: 3210, outputTokens: 50, costUsd: 0.12 }]);
  });

  it("reports nothing when the envelope has no usage", async () => {
    const { usage } = await askWith(claudeAdapter(), JSON.stringify({ type: "result", is_error: false, result: "x" }));
    expect(usage).toEqual([]);
  });
});

const JSONL = [
  { type: "thread.started", thread_id: "t" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "i0", type: "reasoning", text: "thinking" } },
  { type: "item.completed", item: { id: "i1", type: "agent_message", text: "preamble" } },
  { type: "item.completed", item: { id: "i2", type: "agent_message", text: "final answer" } },
  { type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 800, output_tokens: 40 } },
].map((e) => JSON.stringify(e)).join("\n");

describe("codex usage", () => {
  it("runs exec --json and answers with the last agent message, tokens from turn.completed", async () => {
    const { text, usage, args } = await askWith(codexAdapter() as any, JSONL);
    expect(args).toContain("--json");
    expect(args.indexOf("--json")).toBeLessThan(args.indexOf("-"));
    expect(text).toBe("final answer");
    expect(usage).toEqual([{ inputTokens: 900, outputTokens: 40 }]);
  });

  it("passes plain (non-JSONL) stdout through unchanged", async () => {
    const r = await runCodex("just text\n");
    expect(r.text).toBe("just text\n");
    expect(r.usage).toEqual([]);
  });

  it("surfaces a failed turn as an exit error", async () => {
    const failed = [{ type: "turn.started" }, { type: "turn.failed", error: { message: "usage limit reached" } }].map((e) => JSON.stringify(e)).join("\n");
    const r = await runCodex(failed);
    expect(r.error?.message).toMatch(/usage limit reached/);
    expect(r.usage).toEqual([]); // a failed turn with no turn.completed spent nothing reported
  });

  it("still reports tokens spent before a later turn fails", async () => {
    const lines = [
      { type: "turn.completed", usage: { input_tokens: 70, output_tokens: 7 } },
      { type: "turn.failed", error: { message: "quota exhausted" } },
    ].map((e) => JSON.stringify(e)).join("\n");
    const r = await runCodex(lines);
    expect(r.error?.kind).toBe("exit");
    expect(r.usage).toEqual([{ inputTokens: 70, outputTokens: 7 }]);
  });

  it("still reports tokens when codex exits nonzero after turn.completed (last line unterminated)", async () => {
    const r = await runCodex(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 1 } }), true);
    expect(r.error?.kind).toBe("exit");
    expect(r.usage).toEqual([{ inputTokens: 5, outputTokens: 1 }]);
  });
});

describe("claude errors", () => {
  it("names the CLI's reason, not the always-present subtype", () => {
    const env = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login" });
    expect(() => parseClaudeResult(env)).toThrow(/Invalid API key/);
  });

  it("keeps the stdout envelope's reason when claude exits nonzero with empty stderr", async () => {
    const env = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Credit balance is too low" });
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () {
      yield env;
      throw new MemberError("claude", "exit", "exit 1", "");
    })());
    try {
      const err = await (async () => { for await (const _ of claudeAdapter().ask("q", new AbortController().signal)) {/* drain */} })()
        .then(() => null, (e) => e);
      expect(err).toBeInstanceOf(MemberError);
      expect(err.kind).toBe("exit");
      expect(err.message).toMatch(/Credit balance is too low/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("codex streaming", () => {
  const ev = (e: object) => JSON.stringify(e) + "\n";

  it("each JSON event keeps runMember's timers alive, so a long healthy run is not killed", async () => {
    // Events arrive 30ms apart (> idle 20ms); the whole run (150ms) outlasts the 50ms grace.
    const lines = [
      ev({ type: "thread.started", thread_id: "t" }),
      ev({ type: "turn.started" }),
      ev({ type: "item.completed", item: { type: "reasoning", text: "r" } }),
      ev({ type: "item.completed", item: { type: "agent_message", text: "final" } }),
      ev({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } }),
    ];
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () {
      for (const l of lines) { await new Promise((r) => setTimeout(r, 30)); yield l; }
    })());
    try {
      const text = await runMember(codexAdapter(), "q", { firstOutputGraceMs: 50, idleMs: 20, hardCeilingMs: 2000 });
      expect(text).toBe("final");
    } finally {
      spy.mockRestore();
    }
  });

  it("parses events split across chunks and discards an oversized event line", async () => {
    const chunks = [
      '{"type":"turn.sta', 'rted"}\n{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"',
      "x".repeat(100), '"}}\n', ev({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
    ];
    const out: string[] = [];
    for await (const c of codexEvents((async function* () { yield* chunks; })(), undefined, 50)) out.push(c);
    expect(out.at(-1)).toBe("ok");
    expect(out.slice(0, -1).every((c) => c === "")).toBe(true);
  });

  it("a turn.failed after a preamble message is a failure, not an answer", async () => {
    const failed = [
      { type: "item.completed", item: { type: "agent_message", text: "working preamble" } },
      { type: "turn.failed", error: { message: "quota exhausted" } },
    ].map((e) => JSON.stringify(e)).join("\n");
    const r = await runCodex(failed);
    expect(r.error?.message).toMatch(/quota exhausted/);
    expect(r.error?.kind).toBe("exit");
    expect(r.text).not.toContain("working preamble");
  });
});

describe("codex nonzero exit", () => {
  it("keeps the failed turn's reason when codex exits nonzero", async () => {
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () {
      yield JSON.stringify({ type: "turn.failed", error: { message: "usage limit reached" } }) + "\n";
      throw new MemberError("codex", "exit", "exit 1", "");
    })());
    try {
      const err = await (async () => { for await (const _ of codexAdapter().ask("q", new AbortController().signal)) {/* drain */} })()
        .then(() => null, (e) => e);
      expect(err?.kind).toBe("exit");
      expect(err?.message).toMatch(/exit 1: codex error: usage limit reached/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("claude error usage", () => {
  const errEnv = JSON.stringify({
    type: "result", subtype: "error_max_structured_output_retries", is_error: true, total_cost_usd: 0.5,
    usage: { input_tokens: 100, output_tokens: 7 },
  });

  it("reports usage from an is_error envelope before throwing", async () => {
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () { yield errEnv; })());
    const usage: MemberUsage[] = [];
    try {
      const err = await (async () => { for await (const _ of claudeAdapter().ask("q", new AbortController().signal, { onUsage: (u) => usage.push(u) })) {/* drain */} })()
        .then(() => null, (e) => e);
      expect(err?.kind).toBe("exit");
      expect(usage).toEqual([{ inputTokens: 100, outputTokens: 7, costUsd: 0.5 }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("reports usage when claude exits nonzero with an error envelope", async () => {
    const spy = vi.spyOn(spawnMod, "spawnStream").mockImplementation(() => (async function* () {
      yield errEnv;
      throw new MemberError("claude", "exit", "exit 1", "");
    })());
    const usage: MemberUsage[] = [];
    try {
      const err = await (async () => { for await (const _ of claudeAdapter().ask("q", new AbortController().signal, { onUsage: (u) => usage.push(u) })) {/* drain */} })()
        .then(() => null, (e) => e);
      expect(err?.kind).toBe("exit");
      expect(usage).toEqual([{ inputTokens: 100, outputTokens: 7, costUsd: 0.5 }]);
    } finally {
      spy.mockRestore();
    }
  });
});
