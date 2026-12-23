import { describe, it, expect, afterAll } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENTRIES, launch } from "./helpers/cli-child.js";

// `council mcp` over real stdio, as raw JSON-RPC lines. No member CLI is on PATH, so nothing can spend.
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
const call = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

/** Sends the requests, closes stdin once every id has been answered, and reads the pipe to EOF.
 *  After a probing ask the server lingers on the 15 s doctor timer, so it is stopped with SIGTERM
 *  (mcp.ts exits 143 on it) once every answer is in; what it already wrote is still read to EOF. */
async function serve(env: Record<string, string>, requests: Array<{ id: number }>) {
  const h = launch({ entry: ENTRIES.test, args: ["mcp"], env, stdin: "open" });
  for (const m of [INIT, { jsonrpc: "2.0", method: "notifications/initialized" }, ...requests]) h.child.stdin!.write(JSON.stringify(m) + "\n");
  for (const { id } of requests) await h.waitFor("stdout", new RegExp(`"id":${id}[,}]`));
  h.child.stdin!.end();
  h.child.kill("SIGTERM");
  const r = await h.result;
  const msgs = r.stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { r, msgs, byId: (id: number) => msgs.find((m) => m.id === id) };
}

describe("council mcp over real stdio", () => {
  it("the test entry injects the policy home into the stdio server (never the account's real store)", async () => {
    const policyHome = mkdtempSync(join(tmpdir(), "council-mcp-entry-pol-"));
    try {
      const d = join(policyHome, ".council-workspace-policies");
      mkdirSync(d, { mode: 0o700 }); chmodSync(d, 0o700);
      writeFileSync(join(d, "a.json"), "{}", { mode: 0o600 });
      const { byId } = await serve({ HOME: policyHome, COUNCIL_TEST_POLICY_HOME: policyHome }, [call(2, "ask_council", { question: "q", members: ["claude", "codex"] })]);
      expect(byId(2).result.isError).toBe(true);
      expect(byId(2).result.content[0].text).toContain("ask_council cannot verify workspace identity");
    } finally { rmSync(policyHome, { recursive: true, force: true }); }
  });

  // One child serves both generic checks (and both the one- and two-member asks): the first awaiting `it` launches it, the second reuses its answer.
  const home = mkdtempSync(join(tmpdir(), "council-mcp-stdio-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  let generic: ReturnType<typeof serve> | undefined;
  const genericRun = () => (generic ??= serve({ HOME: home, COUNCIL_HOME: home }, [
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    call(3, "preview_council", {}),
    call(4, "ask_council", { question: "q", members: ["claude", "codex"] }),
    call(5, "ask_council", { question: "q", members: ["claude"] }), // one member: reaches the same refusal, not a roster-size error
  ] as Array<{ id: number }>));

  it("serves the real entry point: exactly the two tools, a failing ask, and every stdout line is JSON-RPC", async () => {
    const { msgs, byId } = await genericRun();
    expect(byId(2).result.tools.map((t: { name: string }) => t.name)).toEqual(["ask_council", "preview_council"]);
    expect(byId(3).result.content[0].text).toContain("Available: none");
    expect(byId(4).result.isError).toBe(true);
    expect(byId(4).result.content[0].text).toContain("NO_USABLE_MEMBERS: No usable council members.");
    expect(byId(5).result.isError).toBe(true);
    expect(byId(5).result.content[0].text).toContain("NO_USABLE_MEMBERS: No usable council members.");
    expect(msgs.every((m) => m.jsonrpc === "2.0")).toBe(true);
  });

  it("a failing ask over real stdio writes no run", async () => {
    await genericRun();
    expect(existsSync(join(home, "runs"))).toBe(false);
  });
});
