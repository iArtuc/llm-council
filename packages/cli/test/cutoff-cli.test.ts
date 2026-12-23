import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CouncilMember, MemberError, mockMember } from "@council/engine";
import { parseArgs } from "../src/args.js";
import { runCommand, RunDeps } from "../src/run.js";
import { stubStdin } from "./helpers/main-harness.js";
import { withVirtualTime } from "./helpers/virtual-time.js";

let home: string;
let savedPath: string | undefined, savedHome: string | undefined;
let restoreStdin: () => void;
beforeEach(() => {
  restoreStdin = stubStdin();
  home = mkdtempSync(join(tmpdir(), "council-cutoffcli-"));
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = home; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  restoreStdin();
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const answering = (id: string, delayMs = 0): CouncilMember => {
  const m = mockMember({ id, respond: (p) => (p.includes("chairman") ? `VERDICT by ${id}` : `answer from ${id}`) });
  return { ...m, async *ask(p, s, o) { if (delayMs && !p.includes("chairman")) await new Promise((r) => setTimeout(r, delayMs)); yield* m.ask(p, s, o); } };
};

function harness(roster: (ids: string[]) => CouncilMember[]) {
  let o = "", e = "";
  const deps: RunDeps = {
    roster, doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
    cwd: home, policyHome: home, out: (s) => { o += s + "\n"; }, err: (s) => { e += s + "\n"; },
  };
  return { deps, out: () => o, err: () => e };
}

describe("quick answer cutoff in the CLI", () => {
  it("--quick --deadline 60 --chair-reserve 55 --json: cuts the hung member and still gives a verdict", async () => {
    let fired = false;
    const hung: CouncilMember = {
      id: "gemini", name: "gemini",
      async *ask(_p, signal) {
        await new Promise<void>((_r, rej) => signal.addEventListener("abort", () => { fired = true; rej(new MemberError("gemini", "cancelled", "aborted")); }, { once: true }));
      },
    };
    const h = harness((ids) => ids.map((id) => (id === "gemini" ? hung : answering(id))));
    const t0 = Date.now();
    const code = await withVirtualTime(() => runCommand(parseArgs(["q", "--quick", "--deadline", "60", "--chair-reserve", "55", "--members", "claude,codex,gemini", "--json"]), h.deps));
    expect(code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(60_000);
    const t = JSON.parse(h.out());
    expect(t.verdict).toBeTruthy();
    expect(t.cutoffMembers).toEqual(["gemini"]);
    expect(fired).toBe(true);
    expect(h.err()).toMatch(/cutoff: answers from claude, codex; gemini cut off after 5s/);
    const id = readdirSync(join(home, "runs")).find((f) => f.endsWith(".md"))!;
    expect(readFileSync(join(home, "runs", id), "utf8")).toContain("cut off: gemini");
  });

  it("--quick --deadline 10 uses a 5s reserve", async () => {
    const h = harness((ids) => ids.map((id) => (id === "gemini" ? answering(id, 8000) : answering(id))));
    const code = await withVirtualTime(() => runCommand(parseArgs(["q", "--quick", "--deadline", "10", "--members", "claude,codex,gemini", "--no-save"]), h.deps));
    expect(code).toBe(0);
    expect(h.err()).toContain("cut off after 5s");
  });

  it("a non-quick --deadline run has no cutoff", async () => {
    const h = harness((ids) => ids.map((id) => (id === "claude" ? answering(id, 6000) : answering(id))));
    const code = await withVirtualTime(() => runCommand(parseArgs(["q", "--deadline", "10", "--rounds", "0", "--members", "claude,codex", "--json", "--no-save"]), h.deps));
    expect(code).toBe(0);
    const t = JSON.parse(h.out());
    expect(t.answers.claude).toBe("answer from claude");
    expect(t.cutoffMembers).toBeUndefined();
    expect(h.err()).not.toContain("cutoff:");
  });
});
