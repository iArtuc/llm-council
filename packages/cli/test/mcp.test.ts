import { describe, it, expect, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { checkLocalReadiness, LocalCheck, ALL_MEMBERS, CouncilMember, dryRunMember, MAX_ACTIVE_RUNS, mockMember, MemberError, UNRANKED_NOTE, skippedLine } from "@council/engine";
import { writePolicy } from "@council/engine";
import { buildMcpServer, McpDeps } from "../src/mcp.js";

// Mock roster: canned members, an always-ok doctor, no saving. Nothing is spawned.
function deps(over: Partial<McpDeps> = {}): McpDeps {
  return {
    roster: (ids) => ids.map(dryRunMember),
    doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
    save: async () => {},
    policyHome: mkdtempSync(join(tmpdir(), "council-mcp-pol-")),
    ...over,
  };
}

async function connect(d: McpDeps) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer(d);
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

describe("council mcp server", () => {
  it("a verbose ask_council reply keeps its envelope", async () => {
    const { client, close } = await connect(deps({ roster: (ids) => ids.map((id) => mockMember({ id, respond: () => "v".repeat(300_000) })) }));
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude"], rounds: 0 } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.singleMemberAnswer.text).toHaveLength(300_000);
    expect(res.structuredContent).not.toHaveProperty("truncation");
    expect(res.structuredContent).not.toHaveProperty("saveStatus");
    await close();
  });

  it("lists the ask_council tool", async () => {
    const { client, close } = await connect(deps());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["ask_council", "preview_council"]);
    expect(Object.keys((tools[0].inputSchema as any).properties)).toEqual(
      expect.arrayContaining(["question", "mode", "members", "effort", "rounds"]),
    );
    await close();
  });

  it("returns the verdict plus usage, and reports progress", async () => {
    let seenEffort: string | undefined;
    const saved: string[] = [];
    const { client, close } = await connect(deps({
      roster: (ids, effort) => { seenEffort = effort; return ids.map(dryRunMember); },
      save: async (t) => { saved.push(t.runId); },
    }));
    const progress: string[] = [];
    const res: any = await client.callTool(
      { name: "ask_council", arguments: { question: "Is 17 prime?", members: ["claude", "codex", "gemini"], effort: "low", rounds: 0 } },
      { onprogress: (p: any) => progress.push(p.message ?? "") },
    );
    expect(res.isError).toBeFalsy();
    expect("findings" in res.structuredContent).toBe(false);
    const text = res.content[0].text as string;
    expect(text).toMatch(/^VERDICT/);
    expect(text).toContain("── usage ──");
    expect(res.structuredContent.chairman).toBe("claude");
    expect(res.structuredContent.usage.length).toBeGreaterThan(0);
    expect(seenEffort).toBe("low");
    expect(progress.some((m) => m.includes("answer"))).toBe(true);
    expect(saved).toHaveLength(1);
    await close();
  });

  it("rejects calls past MAX_ACTIVE_RUNS as busy, and frees a slot when a run ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { client, close } = await connect(deps({
      doctor: async (ids) => { await gate; return ids.map((memberId) => ({ memberId, ok: true })); },
    }));
    const ask = () => client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "codex"], rounds: 0 } }) as Promise<any>;
    const running = Array.from({ length: MAX_ACTIVE_RUNS }, ask);
    await new Promise((r) => setTimeout(r, 20)); // let the server reserve every slot
    const busy = await ask();
    expect(busy.isError).toBe(true);
    expect(busy.content[0].text).toMatch(/busy/);
    release();
    for (const r of await Promise.all(running)) expect(r.isError).toBeFalsy();
    expect((await ask()).isError).toBeFalsy();
    await close();
  });

  it("rejects unknown members and empty rosters as tool errors, without running", async () => {
    let ran = false;
    const { client, close } = await connect(deps({ roster: (ids) => { ran = true; return ids.map(dryRunMember); } }));
    const bad: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "nope"] } });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/unknown member/);
    const few: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: [] } });
    expect(few.isError).toBe(true);
    expect(few.content[0].text).toContain("select at least 1 member");
    expect(ran).toBe(false);
    await close();
  });

  it("rejects an empty member id on both tools without probing or running", async () => {
    let probed = false, ran = false;
    const { client, close } = await connect(deps({
      doctor: async (ids) => { probed = true; return ids.map((memberId) => ({ memberId, ok: true })); },
      roster: (ids) => { ran = true; return ids.map(dryRunMember); },
    }));
    for (const name of ["ask_council", "preview_council"]) {
      const res: any = await client.callTool({ name, arguments: { question: "q", members: ["", "claude"] } });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/unknown member/);
    }
    expect(probed).toBe(false);
    expect(ran).toBe(false);
    await close();
  });

  it("bounds the members array and each id in the schema, without running", async () => {
    let ran = false;
    const { client, close } = await connect(deps({ roster: (ids) => { ran = true; return ids.map(dryRunMember); } }));
    const call = (members: string[]) => client.callTool({ name: "ask_council", arguments: { question: "q", members } })
      .then((r: any) => r, (e: Error) => ({ isError: true, content: [{ text: e.message }] }));
    const many: any = await call(Array(ALL_MEMBERS.length + 1).fill("claude"));
    expect(many.isError).toBe(true);
    const long: any = await call(["claude", "x".repeat(65)]);
    expect(long.isError).toBe(true);
    expect(long.content[0].text).not.toMatch(/unknown member/); // rejected by the schema, before the handler
    expect(ran).toBe(false);
    await close();
  });

  it("requires an artifact for critique/review", async () => {
    const { client, close } = await connect(deps());
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", mode: "review" } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/artifact/);
    await close();
  });

  it("errors when no member CLI is available", async () => {
    const { client, close } = await connect(deps({
      doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: "not found" })),
    }));
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "codex"] } });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.code).toBe("NO_USABLE_MEMBERS");
    expect(res.content[0].text).toContain("NO_USABLE_MEMBERS: No usable council members.");
    await close();
  });

  it("returns a tool error when the council produces no verdict", async () => {
    const down = (id: string) => mockMember({ id, respond: () => { throw new MemberError(id, "exit", "down"); } });
    const { client, close } = await connect(deps({ roster: (ids) => ids.map(down) }));
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "codex"] } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/no usable answers/);
    await close();
  });
});

describe("council mcp over stdio", () => {
  it("quick: one pass (members + 1 calls), defaults effort to low", async () => {
    let asks = 0;
    let seenEffort: string | undefined;
    const counting = (id: string): CouncilMember => {
      const m = dryRunMember(id);
      return { ...m, ask: (p, s, o) => { asks++; return m.ask(p, s, o); } };
    };
    const { client, close } = await connect(deps({ roster: (ids, effort) => { seenEffort = effort; return ids.map(counting); } }));
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "codex", "gemini"], quick: true, rounds: 2 } });
    expect(res.isError).toBeFalsy();
    expect(asks).toBe(4);
    expect(seenEffort).toBe("low");
    expect(res.structuredContent.verdict).toBeTruthy();
    await close();
  });

  it("quick cutoff: a hanging member is cut off and the others still get a verdict", async () => {
    const hang = (id: string): CouncilMember => ({
      id, name: id,
      async *ask(_p, signal) {
        await new Promise<void>((_r, rej) => signal.addEventListener("abort", () => rej(new MemberError(id, "cancelled", "aborted")), { once: true }));
      },
    });
    const { client, close } = await connect(deps({
      quickAnswerCutoffMs: 100,
      roster: (ids) => ids.map((id) => (id === "gemini" ? hang(id) : dryRunMember(id))),
    }));
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "codex", "gemini"], quick: true } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.verdict).toBeTruthy();
    expect(res.structuredContent.cutoffMembers).toEqual(["gemini"]);
    await close();
  });

  it("quick: a failed chair returns an error with the completed answers", async () => {
    const roster = (ids: string[]) => ids.map((id) => mockMember({
      id,
      respond: (p) => {
        if (p.includes("council chairman")) throw new MemberError(id, "exit", "chair boom");
        return `answer from ${id}`;
      },
    }));
    const { client, close } = await connect(deps({ roster }));
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "codex"], quick: true } });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.outcome).toBe("no_verdict");
    const text = res.content[0].text as string;
    expect(text).toMatch(/^no verdict: quick chairman failed/);
    expect(text).toContain("[claude]\nanswer from claude");
    expect(text).toContain("[codex]\nanswer from codex");
    await close();
  });
});

describe("council mcp honesty", () => {
  const callAsk = async (d: McpDeps, args: Record<string, unknown>) => {
    const { client, close } = await connect(d);
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", rounds: 0, ...args } });
    await close();
    return res;
  };
  const failing = (ids: string[], failIds: string[], failChair = false, failRank: string[] = []) => ids.map((id) => mockMember({
    id,
    respond: (p) => {
      if (/chairman/i.test(p)) { if (failChair) throw new MemberError(id, "exit", "chair boom"); return `VERDICT by ${id}`; }
      if (p.includes('"ranking"')) {
        if (failRank.includes(id)) throw new MemberError(id, "exit", "rank boom");
        const labels = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
        return JSON.stringify({ ranking: labels, critiques: Object.fromEntries(labels.map((l) => [l, "ok"])) });
      }
      if (failIds.includes(id) && !p.includes('"ranking"')) throw new MemberError(id, "exit", "answer boom");
      return `answer from ${id}`;
    },
  }));

  it("noSave controls the saver, on success and on failure", async () => {
    for (const [noSave, expected] of [[undefined, 1], [false, 1], [true, 0]] as const) {
      let saves = 0;
      const d = deps({ save: async () => { saves++; } });
      await callAsk(d, { members: ["claude", "codex"], ...(noSave === undefined ? {} : { noSave }) });
      expect(saves).toBe(expected);
    }
    let saves = 0;
    const down = deps({ roster: (ids) => failing(ids, ids), save: async () => { saves++; } });
    const res = await callAsk(down, { members: ["claude", "codex"], noSave: true });
    expect(res.isError).toBe(true);
    expect(saves).toBe(0);
  });

  it("preview_council reports requested/usable/skipped in request order with no roster, save or model call", async () => {
    let roster = 0, saves = 0;
    const { client, close } = await connect(deps({
      roster: (ids) => { roster++; return ids.map(dryRunMember); },
      save: async () => { saves++; },
      doctor: async (ids) => ids.map((memberId) => (memberId === "gemini" ? { memberId, ok: false, error: "not found" } : { memberId, ok: true })),
    }));
    const res: any = await client.callTool({ name: "preview_council", arguments: { members: ["codex", "claude", "codex", "gemini"] } });
    expect(res.structuredContent).toEqual({
      requestedMembers: ["codex", "claude", "gemini"],
      usableMembers: ["codex", "claude"],
      skippedMembers: [{ memberId: "gemini", reason: "not found" }],
      localChecks: [], targetTool: "ask_council", askCouncilBlocked: false,
    });
    expect(res.content[0].text.startsWith("Readiness for ask_council\nAvailable: codex, claude")).toBe(true);
    expect(res.content[0].text).toContain("Skipped gemini: not found (install it, or leave it out of --members; see council doctor)");
    expect(roster + saves).toBe(0);
    await close();
  });

  it("preview_council with nothing available is not an error; an unknown id never reaches the doctor", async () => {
    let probes = 0;
    const { client, close } = await connect(deps({
      doctor: async (ids) => { probes++; return ids.map((memberId) => ({ memberId, ok: false, error: "not found" })); },
    }));
    const none: any = await client.callTool({ name: "preview_council", arguments: {} });
    expect(none.isError).toBeFalsy();
    expect(none.content[0].text.startsWith("Readiness for ask_council\nAvailable: none")).toBe(true);
    probes = 0;
    const bad: any = await client.callTool({ name: "preview_council", arguments: { members: ["nope"] } });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({ code: "INVALID_INPUT", targetTool: "ask_council", askCouncilBlocked: false });
    expect(probes).toBe(0);
    await close();
  });

  it("preview_council refuses schema-invalid input with INVALID_INPUT and the gate fields", async () => {
    let probes = 0;
    const { client, close } = await connect(deps({ doctor: async (ids) => { probes++; return ids.map((memberId) => ({ memberId, ok: true })); } }));
    for (const members of ["claude", [1], Array(ALL_MEMBERS.length + 1).fill("claude")]) {
      const res: any = await client.callTool({ name: "preview_council", arguments: { members } });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ code: "INVALID_INPUT", targetTool: "ask_council", askCouncilBlocked: false });
    }
    expect(probes).toBe(0);
    await close();
  });

  it("preview_council maps a throwing probe to PREFLIGHT_FAILED with the gate fields, cause on stderr only", async () => {
    const w = vi.spyOn(process.stdout, "write");
    const e = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const over of [{ doctor: async () => { throw new Error("boom"); } }, { readiness: async () => { throw new Error("boom"); } }] as Partial<McpDeps>[]) {
        const { client, close } = await connect(deps(over));
        const res: any = await client.callTool({ name: "preview_council", arguments: { members: ["claude", "local-qwen"] } });
        await close();
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toEqual({ code: "PREFLIGHT_FAILED", message: "Could not check council member readiness.", targetTool: "ask_council", askCouncilBlocked: false });
        expect(res.content[0].text).not.toContain("boom");
      }
      expect(e).toHaveBeenCalled();
      expect(w).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  describe("preview_council local readiness", () => {
    const chk = (memberId: string, tag: string, install: LocalCheck["install"]): LocalCheck => ({
      memberId, tag, private: false, endpoint: "http://127.0.0.1:1", cli: "ok", daemon: "reachable", install, ready: install === "installed",
      ...(install === "missing" ? { reason: "not in /api/tags" } : {}),
    });
    const TAGS: Record<string, string> = { "local-qwen": "qwen3.5:27b", "local-gemma": "gemma4:26b", "local-deepseek": "deepseek-r1:32b" };
    const preview = async (d: McpDeps, members: string[]) => {
      const { client, close } = await connect(d);
      try { return (await client.callTool({ name: "preview_council", arguments: { members } })) as any; } finally { await close(); }
    };

    it("reports localChecks in request order, skips the missing one and builds nothing", async () => {
      let roster = 0, saves = 0;
      const d = deps({
        roster: (ids) => { roster++; return ids.map(dryRunMember); }, save: async () => { saves++; },
        readiness: async (ids) => ids.map((id) => chk(id, TAGS[id], id === "local-gemma" ? "missing" : "installed")),
      });
      const res = await preview(d, ["local-gemma", "claude", "local-qwen"]);
      expect(res.structuredContent.localChecks.map((c: LocalCheck) => c.memberId)).toEqual(["local-gemma", "local-qwen"]);
      expect(res.structuredContent.usableMembers).toEqual(["claude", "local-qwen"]);
      expect(res.structuredContent.skippedMembers[0]).toMatchObject({ memberId: "local-gemma" });
      expect(res.structuredContent.skippedMembers[0].reason).toContain("gemma4:26b missing");
      expect(res.content[0].text).toContain("local-gemma gemma4:26b missing");
      expect(roster + saves).toBe(0);
    });
    it("is not an error when no local member is ready", async () => {
      const d = deps({ readiness: async (ids) => ids.map((id) => chk(id, TAGS[id], "missing")) });
      const res = await preview(d, ["local-qwen", "local-gemma", "local-deepseek"]);
      expect(res.structuredContent.usableMembers).toEqual([]);
      expect(res.isError).toBeFalsy();
    });
    it("is a tool error for an unparseable OLLAMA_HOST with a local member", async () => {
      vi.stubEnv("OLLAMA_HOST", "ftp://x");
      try {
        const res = await preview(deps({ readiness: async () => [] }), ["local-qwen"]);
        expect(res.isError).toBe(true);
        expect(res.structuredContent.code).toBe("CONFIG_INVALID");
      } finally { vi.unstubAllEnvs(); }
    });
    it("unbound with a policy on the account: ask_council is disabled, members are still reported", async () => {
      const policyHome = mkdtempSync(join(tmpdir(), "council-mcp-pol-"));
      await writePolicy(policyHome, "/some/ws", { localOnly: false, noSave: false });
      const res = await preview(deps({ policyHome }), ["claude"]);
      expect(res.structuredContent.askCouncilBlocked).toBe(true);
      expect(res.structuredContent.askCouncilBlock).toEqual({ code: "POLICY_REFUSED", message: "ask_council cannot verify workspace identity. Use the CLI from your workspace." });
      expect(res.structuredContent.usableMembers).toEqual(["claude"]);
      expect(res.content[0].text.split("\n")[0]).toBe("Readiness for ask_council (policy-blocked)");
      expect(res.content[0].text).toContain("ask_council is disabled");
    });
    it("has no askCouncilBlock without a policy, and states the hosted check only when a hosted member was checked", async () => {
      const d = deps({ readiness: async (ids) => ids.map((id) => chk(id, TAGS[id], "installed")) });
      const a = await preview(d, ["claude"]);
      expect(a.structuredContent).toMatchObject({ targetTool: "ask_council", askCouncilBlocked: false });
      expect("askCouncilBlock" in a.structuredContent).toBe(false);
      expect(a.content[0].text.split("\n")[0]).toBe("Readiness for ask_council");
      expect(a.content[0].text).toContain("Hosted availability is a CLI version check.");
      const b = await preview(d, ["local-qwen"]);
      expect(b.content[0].text).not.toContain("Hosted availability");
    });
    it("end to end with the real check: only GET /api/tags, local-qwen usable", async () => {
      const paths: string[] = [];
      const srv = createServer((req, res) => { paths.push(req.url ?? ""); res.writeHead(200); res.end(JSON.stringify({ models: [{ name: "qwen3.5:27b" }] })); });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const bin = mkdtempSync(join(tmpdir(), "council-mcp-fake-"));
      writeFileSync(join(bin, "ollama"), "#!/bin/sh\necho ollama version is 0.9.0\n", { mode: 0o755 });
      vi.stubEnv("OLLAMA_HOST", `127.0.0.1:${(srv.address() as AddressInfo).port}`);
      vi.stubEnv("PATH", bin);
      try {
        const res = await preview(deps({ readiness: (ids, o) => checkLocalReadiness(ids, o) }), ["local-qwen"]);
        expect(res.structuredContent.usableMembers).toEqual(["local-qwen"]);
        expect(paths).toEqual(["/api/tags"]);
      } finally { vi.unstubAllEnvs(); srv.close(); }
    });
  });

  it("one selected member returns a single-member answer without a chair call", async () => {
    const prompts: string[] = [];
    const d = deps({ roster: (ids) => ids.map((id) => mockMember({ id, respond: (p) => { prompts.push(p); return `answer from ${id}`; } })) });
    const res = await callAsk(d, { members: ["claude"] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.outcome).toBe("single_member_answer");
    expect(res.structuredContent.singleMemberAnswer).toEqual({ memberId: "claude", text: "answer from claude" });
    expect(res.content[0].text).toContain("Single-member answer (claude)");
    expect(prompts.some((p) => /chairman/i.test(p))).toBe(false);
  });

  it("two members with one failing in answer is a single-member success", async () => {
    const res = await callAsk(deps({ roster: (ids) => failing(ids, ["codex"]) }), { members: ["claude", "codex"] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.outcome).toBe("single_member_answer");
    expect(res.content[0].text).toContain("codex failed in answer (exit): answer boom");
  });

  it("two usable answers with every chair failing is an error with answers and no_verdict", async () => {
    const res = await callAsk(deps({ roster: (ids) => failing(ids, [], true) }), { members: ["claude", "codex"] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("[claude]");
    expect(res.content[0].text).toContain("[codex]");
    expect(res.structuredContent.outcome).toBe("no_verdict");
    expect(res.content[0].text).toMatch(/^no verdict: every chairman attempt failed/);
    expect(res.content[0].text).not.toContain("no usable answers");
  });

  it("a rank failure followed by a verdict lists the failure", async () => {
    const res = await callAsk(deps({ roster: (ids) => failing(ids, [], false, ["codex"]) }), { members: ["claude", "codex", "gemini"] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.outcome).toBe("council_verdict");
    expect(res.structuredContent.stageFailures).toContainEqual(expect.objectContaining({ memberId: "codex", stage: "rank" }));
  });

  it("a decide hold is a successful result with raw text and structured fields", async () => {
    const HOLD = "## Verdict\nHold: wait\n\n## Deciding constraint\nC\n\n## Evidence that would change it\nE\n\n## Points of contention\nP\n\n## Dissent\nD";
    const roster = (ids: string[]) => ids.map((id) => mockMember({
      id,
      respond: (p) => {
        if (/chairman/i.test(p)) return HOLD;
        if (p.includes('"ranking"')) {
          const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
          return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
        }
        return `answer from ${id}`;
      },
    }));
    const res = await callAsk(deps({ roster }), { mode: "decide", members: ["claude", "codex", "gemini"] });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text.startsWith(HOLD)).toBe(true);
    expect(res.structuredContent.verdictSections).toEqual({ verdict: "Hold: wait", disposition: "hold", decidingConstraint: "C", evidenceThatWouldChangeIt: "E", contention: "P", dissent: "D" });
  });

  it("writes nothing to stdout for preview_council or a failing ask_council", async () => {
    const w = vi.spyOn(process.stdout, "write");
    const l = vi.spyOn(console, "log");
    const { client, close } = await connect(deps({ doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: "not found" })) }));
    await client.callTool({ name: "preview_council", arguments: {} });
    await client.callTool({ name: "ask_council", arguments: { question: "q" } });
    await close();
    expect(w).not.toHaveBeenCalled();
    expect(l).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe("mcp workspace policy gate", () => {
  const MSG = "ask_council cannot verify workspace identity. Use the CLI from your workspace.";
  const homeWith = (setup?: (dir: string) => void) => {
    const home = mkdtempSync(join(tmpdir(), "council-mcp-pol-"));
    if (setup) { const d = join(home, ".council-workspace-policies"); mkdirSync(d, { mode: 0o700 }); chmodSync(d, 0o700); setup(d); }
    return home;
  };
  const ask = (client: Client) => client.callTool({ name: "ask_council", arguments: { question: "q", members: ["claude", "codex"], rounds: 0 } });
  const text = (r: any) => JSON.stringify(r.content);

  it("refuses while any policy file exists, without probing; preview still works", async () => {
    let probes = 0;
    const policyHome = homeWith((d) => writeFileSync(join(d, "a.json"), "{}", { mode: 0o600 }));
    const { client, close } = await connect(deps({ policyHome, doctor: async (ids) => { probes++; return ids.map((memberId) => ({ memberId, ok: true })); } }));
    const r: any = await ask(client);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(MSG);
    expect(probes).toBe(0);
    const p: any = await client.callTool({ name: "preview_council", arguments: {} });
    expect(text(p)).toContain("Available:");
    await close();
  });
  it("an inline critique artifact is gated like any other run", async () => {
    const args = { question: "q", mode: "critique", artifact: "some text", members: ["claude", "codex"], rounds: 0 };
    let { client, close } = await connect(deps({ policyHome: homeWith() }));
    expect(!!((await client.callTool({ name: "ask_council", arguments: args })) as any).isError).toBe(false);
    await close();
    let probes = 0;
    ({ client, close } = await connect(deps({ policyHome: homeWith((d) => writeFileSync(join(d, "a.json"), "{}", { mode: 0o600 })), doctor: async (ids) => { probes++; return ids.map((memberId) => ({ memberId, ok: true })); } })));
    const r: any = await client.callTool({ name: "ask_council", arguments: args });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(MSG);
    expect(probes).toBe(0);
    await close();
  });
  it("runs with no policy dir or an empty one, refuses a corrupt file", async () => {
    for (const [setup, blocked] of [[undefined, false], [() => {}, false], [(d: string) => writeFileSync(join(d, "x.json"), "{nope"), true]] as const) {
      const { client, close } = await connect(deps({ policyHome: homeWith(setup as any) }));
      const r: any = await ask(client);
      expect(!!r.isError).toBe(blocked);
      await close();
    }
  });
});

describe("unranked fallback over MCP", () => {
  it("reports the note in progress and text, and exposes the fields", async () => {
    const roster = (ids: string[]) => ids.map((id) => mockMember({
      id,
      respond: (p) => (p.includes("council chairman") ? `VERDICT by ${id}` : p.includes('"ranking"') ? "not json" : `opening by ${id}`),
    }));
    const { client, close } = await connect(deps({ roster }));
    const progress: string[] = [];
    const res: any = await client.callTool(
      { name: "ask_council", arguments: { question: "q", members: ["claude", "codex", "gemini"], rounds: 2 } },
      { onprogress: (p: any) => progress.push(p.message ?? "") },
    );
    expect(progress).toContain(UNRANKED_NOTE);
    expect(res.content[0].text).toContain(UNRANKED_NOTE);
    expect(res.structuredContent.rankingFallback).toBe("no_valid_ballots");
    expect(res.structuredContent.chairInputMemberIds).toEqual(["claude", "codex", "gemini"]);
    await close();
  });
});

describe("ask_council cancellation and saving", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // fake clock for the deadline timers only; real macrotask flushes let the in-memory transport deliver
  const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const CUTOFF = 10_000_000; // never pre-empts the deadline
  /** Waits for the abort, then for the gate (a slow cleanup), then reports cancelled. `answers` first calls return at once.
   *  `seen` counts members that started waiting and those that saw the abort. */
  const gated = (gate: Promise<void>, answers = 0, seen = { started: 0, aborted: 0 }) => {
    const calls: Record<string, number> = {};
    return (id: string): CouncilMember => ({
      id, name: id,
      async *ask(_p, signal) {
        if ((calls[id] = (calls[id] ?? 0) + 1) <= answers) { yield `answer from ${id}`; return; }
        seen.started++;
        if (!signal.aborted) await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        seen.aborted++;
        await gate;
        throw new MemberError(id, "cancelled", "aborted");
      },
    });
  };
  const open = () => { let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); return { gate, release }; };
  const saver = () => { const s = { n: 0, t: undefined as any, meta: undefined as any }; return { s, save: async (t: any, meta: any) => { s.n++; s.t = t; s.meta = meta; } }; };
  const start = async (over: Partial<McpDeps>, args: Record<string, unknown>, signal?: AbortSignal) => {
    // The server arms its deadline timer after real async work (the policy lookup); a test that advances the fake
    // clock before that would never see the deadline fire. A member's first ask is proof the timer exists.
    let asked = 0;
    const roster: McpDeps["roster"] | undefined = over.roster && ((ids, effort, cwd) =>
      over.roster!(ids, effort, cwd).map((m) => ({ ...m, ask: (p, s, o) => { asked++; return m.ask(p, s, o); } })));
    const { client, close } = await connect(deps({ quickAnswerCutoffMs: CUTOFF, quickDeadlineMs: 150, ...over, ...(roster ? { roster } : {}) }));
    const p: Promise<any> = client.callTool({ name: "ask_council", arguments: { question: "q", quick: true, ...args } }, { signal, timeout: 600_000 }).catch((e) => e);
    if (roster) for (const t = Date.now(); asked === 0 && Date.now() - t < 3000;) await new Promise((r) => setImmediate(r));
    return { p, close };
  };

  it("a client cancel before the deadline, or after it, never saves, and the slot recovers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
    for (const cancelFirst of [true, false]) {
      const g = open(); const sv = saver();
      const seen = { started: 0, aborted: 0 };
      const ac = new AbortController();
      const run = await start({ roster: (ids) => ids.map(gated(g.gate, 0, seen)), save: sv.save }, { members: ["claude", "codex"] }, ac.signal);
      // both members are waiting, so the deadline timer is armed before the clock moves
      for (let i = 0; i < 100 && seen.started < 2; i++) await tick(0);
      expect(seen.started).toBe(2);
      if (cancelFirst) { await tick(40); expect(seen.aborted).toBe(0); ac.abort(); await tick(60); await tick(200); }
      else { await tick(300); expect(seen.aborted, "the deadline aborted the members before the cancel").toBe(2); ac.abort(); await tick(60); }
      g.release();
      await run.p; await tick(60);
      expect(sv.s.n, `cancelFirst=${cancelFirst}`).toBe(0);
      await run.close();
    }
    // five more hang-and-cancel calls on one server: a leaked slot would make the sixth call busy
    const g = open(); g.release(); const sv = saver();
    let hang = true;
    const { client, close } = await connect(deps({ quickAnswerCutoffMs: CUTOFF, quickDeadlineMs: 150, roster: (ids) => ids.map(hang ? gated(g.gate) : dryRunMember), save: sv.save }));
    for (let i = 0; i < 5; i++) {
      const ac = new AbortController();
      const p = client.callTool({ name: "ask_council", arguments: { question: "q", quick: true, members: ["claude", "codex"] } }, { signal: ac.signal }).catch(() => {});
      await tick(40); ac.abort(); await p; await tick(40);
    }
    hang = false;
    const ok: any = await client.callTool({ name: "ask_council", arguments: { question: "q", rounds: 0, members: ["claude", "codex"] } }).catch((e) => e);
    expect(String(ok?.content?.[0]?.text ?? ok)).not.toContain("council busy");
    await close();
    } finally { vi.useRealTimers(); }
  });

  it("a deadline alone saves once with the deadline text, for both outcomes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
    for (const [answers, outcome, text] of [[1, "no_verdict", "no verdict: deadline reached after 120s"], [0, "failed", "council failed: deadline reached after 120s"]] as const) {
      const g = open(); const sv = saver();
      const run = await start({ roster: (ids) => ids.map(gated(g.gate, answers)), save: sv.save }, { members: ["claude", "codex"] });
      await tick(350); g.release(); await tick(5000);
      const res = await run.p;
      expect(sv.s.n).toBe(1);
      expect(sv.s.t.error).toBe("deadline reached after 120s");
      expect(sv.s.t.outcome).toBe(outcome);
      expect(sv.s.meta.deadlineSec).toBe(120);
      expect((res.content[0].text as string).toLowerCase()).toMatch(new RegExp("^" + text));
      await run.close();
    }
    } finally { vi.useRealTimers(); }
  });

  it("a deadline alone with noSave saves nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
    const g = open(); const sv = saver();
    const run = await start({ roster: (ids) => ids.map(gated(g.gate, 1)), save: sv.save }, { members: ["claude", "codex"], noSave: true });
    await tick(350); g.release(); await tick(5000); await run.p;
    expect(sv.s.n).toBe(0);
    await run.close();
    } finally { vi.useRealTimers(); }
  });
});


describe("ask_council readiness", () => {
  const miss = (id: string): LocalCheck => ({
    memberId: id, tag: "qwen3.5:27b", private: false, endpoint: "http://127.0.0.1:1", cli: "ok", daemon: "reachable", install: "missing", ready: false, reason: "not in /api/tags",
  });
  const ok = (id: string): LocalCheck => ({ ...miss(id), install: "installed", ready: true, reason: undefined });
  const QWEN_REASON = "qwen3.5:27b missing: not in /api/tags";
  const ask = async (d: McpDeps, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const { client, close } = await connect(d);
    try { return (await client.callTool({ name: "ask_council", arguments: { question: "q", rounds: 0, ...args } }, { signal })) as any; } finally { await close(); }
  };
  const counted = (over: Partial<McpDeps> = {}) => {
    const c = { doctor: 0, readiness: 0, roster: [] as string[][], saves: [] as any[] };
    const d = deps({
      doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
      readiness: async (ids) => { c.readiness++; return ids.map(ok); },
      roster: (ids) => { c.roster.push(ids); return ids.map(dryRunMember); },
      save: async (_t, meta) => { c.saves.push(meta); },
      ...over,
    });
    return { c, d };
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("agrees with preview_council on a missing-tag skip and never rosters the local member", async () => {
    const { c, d } = counted({ readiness: async (ids) => ids.map(miss) });
    const { client, close } = await connect(d);
    const prev: any = await client.callTool({ name: "preview_council", arguments: { members: ["claude", "local-qwen"] } });
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", rounds: 0, members: ["claude", "local-qwen"] } });
    await close();
    expect(res.structuredContent.skippedMembers).toEqual(prev.structuredContent.skippedMembers);
    expect(res.structuredContent.skippedMembers).toEqual([{ memberId: "local-qwen", reason: QWEN_REASON }]);
    expect(res.content[0].text).toContain("Skipped local-qwen:");
    expect(c.roster).toEqual([["claude"]]);
  });
  it("always reports skippedMembers, empty when all are ready", async () => {
    const { d } = counted();
    const res = await ask(d, { members: ["claude", "local-qwen"] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.skippedMembers).toEqual([]);
  });
  it("refuses with NO_USABLE_MEMBERS when everything is skipped", async () => {
    const { c, d } = counted({ doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: false, error: "not found" })), readiness: async (ids) => ids.map(miss) });
    const res = await ask(d, { members: ["claude", "local-qwen"] });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ code: "NO_USABLE_MEMBERS", message: "No usable council members.", outcome: "failed", stageFailures: [] });
    expect(res.structuredContent.skippedMembers).toHaveLength(2);
    expect(res.content[0].text.split("\n")).toEqual(["NO_USABLE_MEMBERS: No usable council members.", ...res.structuredContent.skippedMembers.map((m: any) => skippedLine(m))]);
    expect(res.content[0].text).toContain(`Skipped local-qwen: ${QWEN_REASON}`);
    expect(c.roster).toEqual([]);
    expect(c.saves).toEqual([]);
  });
  it("bypasses a malformed OLLAMA_HOST for hosted-only input and refuses mixed input before any probe", async () => {
    vi.stubEnv("OLLAMA_HOST", "http://[");
    try {
      const a = counted();
      expect((await ask(a.d, { members: ["claude", "codex"] })).isError).toBeFalsy();
      const b = counted();
      const res = await ask(b.d, { members: ["claude", "local-qwen"] });
      expect(res.structuredContent.code).toBe("CONFIG_INVALID");
      expect(b.c.doctor + b.c.readiness).toBe(0);
    } finally { vi.unstubAllEnvs(); }
  });
  it("refuses with POLICY_REFUSED before any probe when the account has a policy", async () => {
    const policyHome = mkdtempSync(join(tmpdir(), "council-mcp-pol-"));
    await writePolicy(policyHome, "/some/ws", { localOnly: false, noSave: false });
    const { c, d } = counted({ policyHome });
    const res = await ask(d);
    expect(res.structuredContent).toEqual({ code: "POLICY_REFUSED", message: "ask_council cannot verify workspace identity. Use the CLI from your workspace." });
    expect(c.doctor + c.readiness + c.roster.length + c.saves.length).toBe(0);
  });
  it("maps a throwing readiness to PREFLIGHT_FAILED and writes nothing to stdout", async () => {
    const w = vi.spyOn(process.stdout, "write");
    const e = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { d } = counted({ readiness: async () => { throw new Error("boom"); } });
      const res = await ask(d, { members: ["claude", "local-qwen"] });
      expect(res.structuredContent).toEqual({ code: "PREFLIGHT_FAILED", message: "Could not check council member readiness." });
      expect(e).toHaveBeenCalled();
      expect(w).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
  it("saves the skip rows, and saves nothing with noSave", async () => {
    const a = counted({ readiness: async (ids) => ids.map(miss) });
    const res = await ask(a.d, { members: ["claude", "local-qwen"] });
    expect(a.c.saves).toHaveLength(1);
    expect(a.c.saves[0].skippedMembers).toEqual(res.structuredContent.skippedMembers);
    const b = counted({ readiness: async (ids) => ids.map(miss) });
    await ask(b.d, { members: ["claude", "local-qwen"], noSave: true });
    expect(b.c.saves).toEqual([]);
  });
  it("cancel during a blocked readiness gives CANCELLED, starts nothing, and frees the slot", async () => {
    let started!: () => void;
    const entered = new Promise<void>((r) => (started = r));
    let blocked = true;
    const { c, d } = counted({ readiness: async (ids, o) => {
      if (!blocked) return ids.map(ok);
      started();
      await new Promise<void>((r) => o.signal?.addEventListener("abort", () => r(), { once: true }));
      return ids.map(ok);
    } });
    const { client, close } = await connect(d);
    const ac = new AbortController();
    const p: Promise<any> = client.callTool({ name: "ask_council", arguments: { question: "q", rounds: 0, members: ["claude", "local-qwen"] } }, { signal: ac.signal }).catch((e) => e);
    await entered;
    ac.abort();
    await p;
    await sleep(20);
    expect(c.roster).toEqual([]);
    expect(c.saves).toEqual([]);
    blocked = false;
    const again: any = await client.callTool({ name: "ask_council", arguments: { question: "q", rounds: 0, members: ["claude", "local-qwen"] } });
    expect(again.isError).toBeFalsy();
    await close();
  });
  it("gives DEADLINE_EXCEEDED when the quick deadline fires during readiness, and the slot is reusable", async () => {
    let blocked = true;
    const { c, d } = counted({ quickDeadlineMs: 20, readiness: async (ids, o) => {
      if (!blocked) return ids.map(ok);
      await new Promise<void>((r) => o.signal?.addEventListener("abort", () => r(), { once: true }));
      return ids.map(ok);
    } });
    const { client, close } = await connect(d);
    const res: any = await client.callTool({ name: "ask_council", arguments: { question: "q", quick: true, members: ["claude", "local-qwen"] } });
    expect(res.structuredContent).toEqual({ code: "DEADLINE_EXCEEDED", message: "deadline reached after 120s" });
    expect(c.roster).toEqual([]);
    expect(c.saves).toEqual([]);
    blocked = false;
    const again: any = await client.callTool({ name: "ask_council", arguments: { question: "q", rounds: 0, members: ["claude", "local-qwen"] } });
    expect(again.isError).toBeFalsy();
    await close();
  });
});
