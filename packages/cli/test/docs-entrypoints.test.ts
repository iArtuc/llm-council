// Keeps the documented commands (skill launcher + examples, README MCP setup) in step with the real CLI:
// each marked fence is tokenized with a restricted tokenizer, parsed by parseArgs and, for the skill, run through main().
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { CouncilMember, coverageOf, loadRun, mockMember, patchOf } from "@council/engine";
import { parseArgs } from "../src/args.js";
import { bindWorktree, buildMcpServer, McpDeps } from "../src/mcp.js";
import type { RunDeps } from "../src/run.js";
import { createHarness, MainHarness, REPO_ROOT } from "./helpers/main-harness.js";

const SKILL = readFileSync(join(REPO_ROOT, "integrations/claude-code/council/SKILL.md"), "utf8");
const README = ["README.md", "docs/cli.md", "docs/setup.md", "docs/claude-code.md"].map((f) => readFileSync(join(REPO_ROOT, f), "utf8")).join("\n"); // the README and its guides

/** Body of the fence directly under `<!-- entrypoint: name -->`; a missing or duplicated marker throws. */
function fence(markdown: string, name: string): string {
  const marker = `<!-- entrypoint: ${name} -->\n`;
  const at = markdown.indexOf(marker);
  if (at < 0) throw new Error(`entrypoint ${name} not found`);
  if (markdown.indexOf(marker, at + 1) >= 0) throw new Error(`entrypoint ${name} appears twice`);
  const m = /^```[a-z]*\n([\s\S]*?)\n```/.exec(markdown.slice(at + marker.length));
  if (!m) throw new Error(`entrypoint ${name} has no fence under it`);
  return m[1];
}

// Written split so launch-guard.test.ts does not take this file for a CLI launcher.
const LAUNCH_ENTRY = "$COUNCIL_REPO/packages/cli/src/" + "index.ts";
const COUNCIL_ARRAY = '"${COUNCIL[@]}"';
/** Fixture values for the path variables the documented commands use. */
const VARS = { COUNCIL_REPO: "/home/me/llm-council", PWD: "/home/me/project" };
/** Shell-like words: quotes, backslash-newline and the exact word "${COUNCIL[@]}" (-> `COUNCIL`). Runs nothing; expands
 *  only `$NAME` for a name in `vars`, and like the shell only unquoted or inside double quotes (single quotes stay literal). */
function tokenize(text: string, vars: Record<string, string> = {}): string[] {
  const out: string[] = [];
  let cur: string | undefined, quote: string | undefined;
  const expand = (i: number): number => {
    const name = /^\$([A-Za-z_]\w*)/.exec(text.slice(i))?.[1];
    if (quote === "'" || !name || !(name in vars)) return 0;
    cur = (cur ?? "") + vars[name];
    return name.length;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) { quote = undefined; continue; }
      if (c === "`" || text.startsWith("$(", i)) throw new Error("command substitution");
      if (/^<[A-Za-z][\w-]*>/.test(text.slice(i))) throw new Error("placeholder");
      const n = expand(i);
      if (n) { i += n; continue; }
      cur += c;
      continue;
    }
    if (cur === undefined && text.startsWith(COUNCIL_ARRAY, i)) { out.push("COUNCIL"); i += COUNCIL_ARRAY.length - 1; continue; }
    if (c === "\\" && text[i + 1] === "\n") { i++; continue; }
    if (/[<>|;&`]/.test(c) || text.startsWith("$(", i)) throw new Error(`unsupported shell syntax: ${c}`);
    if (c === '"' || c === "'") { quote = c; cur ??= ""; continue; }
    if (/\s/.test(c)) { if (cur !== undefined) { out.push(cur); cur = undefined; } continue; }
    const n = expand(i);
    if (n) { i += n; continue; }
    cur = (cur ?? "") + c;
  }
  if (quote) throw new Error("unclosed quote");
  if (cur !== undefined) out.push(cur);
  return out;
}

/** The words after the `--` of a documented `claude mcp add` command. */
const afterDashes = (t: string[]) => t.slice(t.indexOf("--") + 1);
const exampleWords = (name: string) => tokenize(fence(SKILL, name));
/** The concrete fake hash the guarded example carries (a real run substitutes the preview's). */
const FAKE_HASH = "sha256:" + "0123456789abcdef".repeat(4);

describe("tokenize", () => {
  it("splits words, quotes, continuations and the COUNCIL array", () => {
    expect(tokenize('a "b c" d')).toEqual(["a", "b c", "d"]);
    expect(tokenize("a \\\n  b")).toEqual(["a", "b"]);
    expect(tokenize('"${COUNCIL[@]}" review --diff')).toEqual(["COUNCIL", "review", "--diff"]);
    expect(tokenize('--context-file "docs/sync contract.md"')).toEqual(["--context-file", "docs/sync contract.md"]);
    expect(tokenize('"$COUNCIL_REPO/x"')).toEqual(["$COUNCIL_REPO/x"]);
  });
  it("expands the given path variables unquoted or double-quoted, never single-quoted", () => {
    expect(tokenize(`$PWD "$PWD/a" '$PWD' "$COUNCIL_REPO/x" $OTHER`, VARS)).toEqual(["/home/me/project", "/home/me/project/a", "$PWD", "/home/me/llm-council/x", "$OTHER"]);
  });
  it("throws on redirects, pipes, separators, substitution, open quotes and placeholders", () => {
    for (const bad of ["q < /dev/null", "a > b", "a | b", "a; b", "$(x)", '"open', '"<question>"']) expect(() => tokenize(bad), bad).toThrow();
  });
  it("fence returns the body under the marker; a missing or duplicated marker throws", () => {
    const md = "<!-- entrypoint: x -->\n```bash\nbody\n```\n";
    expect(fence(md, "x")).toBe("body");
    expect(() => fence(md, "y")).toThrow();
    expect(() => fence(md + md, "x")).toThrow();
  });
});

describe("skill text", () => {
  it("documents the launcher with the council tsconfig", () => {
    const body = fence(SKILL, "launcher");
    expect(body).toContain('COUNCIL_REPO="${COUNCIL_REPO:-$HOME/ai/llm-council}"');
    const arr = /COUNCIL=\(([\s\S]*?)\)\s*$/.exec(body.split("\n").filter((l) => l.startsWith("COUNCIL=(")).join("\n"))![1];
    expect(tokenize(arr)).toEqual(["$COUNCIL_REPO/node_modules/.bin/tsx", "--tsconfig", "$COUNCIL_REPO/tsconfig.base.json", LAUNCH_ENTRY]);
    expect(tokenize(arr, VARS)[0]).toBe("/home/me/llm-council/node_modules/.bin/tsx");
  });
  it("every example starts with the launcher and parses to the documented options", () => {
    for (const n of ["contract-preview", "contract-review", "quick-review", "decide-hold", "solo-review", "untracked-review"]) expect(exampleWords(n)[0], n).toBe("COUNCIL");
    const p = (n: string) => parseArgs(exampleWords(n).slice(1));
    const ctx = ["docs/sync contract.md"];
    expect(p("contract-preview")).toMatchObject({ mode: "review", diff: true, preview: true, json: true, contextFiles: ctx, noProfile: true, members: ["codex", "gemini", "local-qwen"], chairman: { mode: "voted" } });
    expect(p("contract-review")).toMatchObject({ preview: false, requireFingerprint: FAKE_HASH, members: ["codex", "gemini", "local-qwen"], chairman: { mode: "voted" }, contextFiles: ctx });
    expect(p("quick-review")).toMatchObject({ quick: true, deadline: 120, members: ["codex", "gemini"], chairman: { mode: "fixed", id: "codex" }, json: true });
    expect(p("decide-hold")).toMatchObject({ mode: "decide", question: "Ship the sync migration now or wait?", files: ["docs/rollout.md"], chairman: { mode: "voted" } });
    expect(p("solo-review")).toMatchObject({ mode: "review", diff: true, members: ["codex"], json: true });
    expect(p("untracked-review")).toMatchObject({ mode: "review", diff: true, includeUntracked: true, paths: ["src/new.ts"], members: ["codex"], json: true });
  });
  it("a --no-save policy applied to the preview the way the skill says still parses", () => {
    expect(SKILL).toContain("- `--no-save`: pass `--no-save` and `--json`. A diff review preview takes both");
    const withPolicy = (n: string) => [...exampleWords(n).slice(1), "--no-save", "--json"];
    expect(parseArgs(withPolicy("contract-preview"))).toMatchObject({ preview: true, noSave: true, json: true });
    expect(parseArgs(withPolicy("contract-review"))).toMatchObject({ preview: false, noSave: true, json: true, requireFingerprint: FAKE_HASH });
  });
  it("mentions the reporting fields and the shared cap", () => {
    for (const s of ["decidingConstraint", "evidenceThatWouldChangeIt", "soloReview.memberId", "cutoffMembers", "24,000"]) expect(SKILL).toContain(s);
  });
});

describe("README MCP setup", () => {
  const PREFIX = ["/home/me/llm-council/node_modules/.bin/tsx", "--tsconfig", "/home/me/llm-council/tsconfig.base.json", "/home/me/llm-council/packages/cli/src/" + "index.ts"];
  it("local scope launches tsx directly and binds $PWD", () => assertLocal(README));
  it("a single-quoted path variable in the local command is caught", () => {
    const body = fence(README, "mcp-local");
    const mutate = (from: string, to: string) => README.replace(body, body.replace(from, to));
    expect(() => assertLocal(README)).not.toThrow();
    expect(() => assertLocal(mutate('--worktree "$PWD"', "--worktree '$PWD'"))).toThrow();
    expect(() => assertLocal(mutate('"$COUNCIL_REPO/tsconfig.base.json"', "'$COUNCIL_REPO/tsconfig.base.json'"))).toThrow();
  });
  it("warns that the registration is per checkout and keeps .mcp.json out of version control", () => {
    for (const s of ["not shareable", "Register it again from every other worktree", "Keep that file out of version control"]) expect(README).toContain(s);
  });
  it("user scope has no worktree", () => {
    const user = tokenize(fence(README, "mcp-user"), VARS);
    expect(user).toContain("user");
    expect(user[user.indexOf("--scope") + 1]).toBe("user");
    const words = afterDashes(user);
    expect(words.slice(0, 4)).toEqual(PREFIX);
    const a = parseArgs(words.slice(4));
    expect(a.command).toBe("mcp");
    expect(a.mcpWorktree).toBeUndefined();
  });
  it(".mcp.json equals the local command", () => {
    const j = JSON.parse(fence(README, "mcp-json")).mcpServers.council;
    expect(j.type).toBe("stdio");
    expect([j.command, ...j.args]).toEqual(afterDashes(localWords(README)));
  });

  const localWords = (md: string) => tokenize(fence(md, "mcp-local"), VARS);
  function assertLocal(md: string) {
    const local = localWords(md);
    expect(local.slice(0, 9)).toEqual(["claude", "mcp", "add", "--transport", "stdio", "--scope", "local", "council", "--"]);
    const words = afterDashes(local);
    expect(words.slice(0, 4)).toEqual(PREFIX);
    expect(parseArgs(words.slice(4))).toMatchObject({ command: "mcp", mcpWorktree: "/home/me/project" });
  }
});

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const mk = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
// Fixture setup must never reach the caller's repo, index, config or hooks (say when run from a git hook).
const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync(GIT, ["-c", "core.hooksPath=/dev/null", "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

let fixture: string, bin: string;
beforeAll(() => {
  fixture = mk("council-docs-repo-"); bin = mk("council-docs-bin-");
  symlinkSync(GIT, join(bin, "git"));
  git(fixture, "init", "-q", "-b", "main");
  mkdirSync(join(fixture, "src")); mkdirSync(join(fixture, "docs"));
  writeFileSync(join(fixture, "src/sync.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
  writeFileSync(join(fixture, "docs/sync contract.md"), "CONTRACT-MARKER sync must be idempotent\n");
  writeFileSync(join(fixture, "docs/rollout.md"), "Rollout plan\n");
  git(fixture, "add", "."); git(fixture, "commit", "-qm", "base");
  writeFileSync(join(fixture, "src/sync.ts"), "const a = 1;\nconst b = eval(x);\nconst c = 3;\n");
});
afterAll(() => { for (const d of [fixture, bin]) rmSync(d, { recursive: true, force: true }); });

const FINDINGS = "```json\n" + JSON.stringify({ findings: [{ path: "src/sync.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "const b = eval(x);", impact: "rce" }] }) + "\n```";
const HOLD = "## Verdict\nHold: wait for the staging drill.\n\n## Deciding constraint\nRollback must finish within the ten-minute rollback requirement.\n\n## Evidence that would change it\nA timed staging drill with a clean reconciliation report.\n\n## Points of contention\nSpeed versus safety.\n\n## Dissent\nShip now.";

function stubs() {
  const c = { doctor: 0, roster: 0, asks: 0 };
  const make = (id: string): CouncilMember => mockMember({
    id,
    respond: (p) => {
      c.asks++;
      if (p.includes("You are the chairman")) return p.includes("Ship the sync migration") ? HOLD : `VERDICT\n\n${FINDINGS}`;
      if (p.includes('"ranking"')) {
        const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
        return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
      }
      return `opening by ${id}\n\n${FINDINGS}`;
    },
  });
  const deps: Partial<RunDeps> = {
    roster: (ids) => { c.roster++; return ids.map(make); },
    doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
  };
  return { c, deps, make };
}

describe("skill examples through main()", () => {
  let h: MainHarness;
  afterEach(() => h.cleanup());
  /** `edit` rewrites the example's words (the guarded example gets the preview's real hash); `again` reuses the stubs and store of an earlier run. */
  const run = (name: string, edit: (w: string[]) => string[] = (w) => w, again?: ReturnType<typeof run>) => {
    if (!again) h = createHarness();
    const s = again?.s ?? stubs();
    const words = edit(exampleWords(name).slice(1));
    return { s, go: () => h.run(words, { cwd: fixture, path: bin, deps: s.deps, env: { OLLAMA_HOST: "http://127.0.0.1:11434" } }) };
  };
  const saved = () => existsSync(join(h.home, "runs"));

  it("contract-preview prints one JSON plan, spends nothing and saves nothing", async () => {
    const { s, go } = run("contract-preview");
    const r = await go();
    expect(r.code).toBe(0);
    const plan = JSON.parse(r.stdout);
    expect(plan).toMatchObject({ status: "ready", mode: "review" });
    expect(plan.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(plan.attachments.map((a: { path: string }) => a.path)).toEqual(["docs/sync contract.md"]);
    expect(s.c.asks).toBe(0);
    expect(saved()).toBe(false);
  });
  it("contract-review with the fake hash exits 4, calls no member and saves nothing", async () => {
    const { s, go } = run("contract-review");
    const r = await go();
    expect(r.code).toBe(4);
    expect(r.stderr).toContain(`fingerprint mismatch: expected ${FAKE_HASH}`);
    expect(s.c.asks).toBe(0);
    expect(saved()).toBe(false);
  });
  it("contract-review with the preview's hash keeps findings and coverage on the patch, not the contract", async () => {
    const first = run("contract-preview");
    const hash = JSON.parse((await first.go()).stdout).fingerprint as string;
    const { go } = run("contract-review", (w) => [...w.map((x) => (x === FAKE_HASH ? hash : x)), "--json"], first);
    const r = await go();
    expect(r.code).toBe(0);
    process.env.COUNCIL_HOME = h.home;
    try {
      const id = JSON.parse(r.stdout).runId as string;
      const rec = (await loadRun(id))!;
      const cov = coverageOf(rec)!;
      expect(cov.status).toBe("known");
      expect((cov as any).files.map((f: any) => f.path)).toEqual(["src/sync.ts"]);
      expect(patchOf(rec)).not.toContain("CONTRACT-MARKER");
      expect(JSON.stringify((rec.artifactSource as any).contextFiles)).toContain("docs/sync contract.md");
    } finally { delete process.env.COUNCIL_HOME; }
  });
  it("quick-review makes one answer each plus one chair call", async () => {
    const { s, go } = run("quick-review");
    const r = await go();
    expect(r.code).toBe(0);
    expect(s.c.asks).toBe(3);
    expect(JSON.parse(r.stdout).outcome).toBe("council_verdict");
  });
  it("decide-hold reports the hold, its constraint and evidence", async () => {
    const { go } = run("decide-hold");
    const r = await go();
    expect(r.code).toBe(0);
    const vs = JSON.parse(r.stdout).verdictSections;
    expect(vs.disposition).toBe("hold");
    expect(vs.decidingConstraint).toContain("ten-minute rollback");
    expect(vs.evidenceThatWouldChangeIt).toContain("staging drill");
  });
  it("solo-review is one call and a solo_review outcome", async () => {
    const { s, go } = run("solo-review");
    const r = await go();
    expect(r.code).toBe(0);
    expect(s.c.asks).toBe(1);
    const j = JSON.parse(r.stdout);
    expect(j.outcome).toBe("solo_review");
    expect(j.soloReview.memberId).toBe("codex");
  });
});

describe("documented MCP worktree", () => {
  it("binds the documented worktree word and lists review_diff only when bound", async () => {
    const wtWord = parseArgs(afterDashes(tokenize(fence(README, "mcp-local"), { ...VARS, PWD: fixture })).slice(4)).mcpWorktree!;
    const unrelated = mk("council-docs-unrel-");
    const policyHome = mk("council-docs-pol-");
    const savedPath = process.env.PATH;
    const c = { roster: 0, doctor: 0 };
    const s = stubs();
    const base = {
      roster: (ids: string[]) => { c.roster++; return ids.map(s.make); },
      doctor: async (ids: string[]) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
      save: async () => {}, policyHome,
    } as McpDeps;
    const names = async (d: McpDeps) => {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const server = buildMcpServer(d);
      await server.connect(st);
      const client = new Client({ name: "test", version: "0" });
      await client.connect(ct);
      try { return (await client.listTools()).tools.map((t) => t.name); } finally { await client.close(); await server.close(); }
    };
    try {
      process.env.PATH = bin;
      const binding = bindWorktree(wtWord, unrelated);
      expect(binding.root).toBe(fixture);
      expect(await names({ ...base, worktree: binding })).toEqual(["ask_council", "preview_council", "review_diff", "recheck_diff"]);
      process.env.PATH = "/nonexistent";
      expect(await names(base)).toEqual(["ask_council", "preview_council"]);
      expect([c.roster, c.doctor, s.c.asks]).toEqual([0, 0, 0]);
    } finally {
      process.env.PATH = savedPath;
      for (const d of [unrelated, policyHome]) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("README MCP review loop", () => {
  let root: string, mbin: string, phome: string, h: MainHarness;
  let savedPath: string | undefined, savedHome: string | undefined, savedOllama: string | undefined;
  const c = { doctor: 0, readiness: 0, roster: 0, asks: 0 };
  const counts = () => [c.doctor, c.readiness, c.roster, c.asks];
  const runFiles = () => { try { return readdirSync(join(h.home, "runs")).sort(); } catch { return []; } };
  const sync = (line2: string) => writeFileSync(join(root, "src/sync.ts"), `const a = 1;\n${line2}\nconst c = 3;\n`);
  const FIXED_LINE = "const b = fixed;";
  const LOOP_FINDING = "```json\n" + JSON.stringify({ findings: [{ path: "src/sync.ts", line: 2, side: "new", severity: "major", title: "eval", evidence: "const b = eval(x);", impact: "rce" }] }) + "\n```";
  const member = (id: string): CouncilMember => mockMember({
    id,
    respond: (p) => {
      c.asks++;
      if (p.includes("You are rechecking earlier code-review findings")) return JSON.stringify({ results: [{ id: 1, status: "resolved", reason: "fixed", line: 2, quote: FIXED_LINE }] });
      if (p.includes("You are the chairman")) return `VERDICT\n\n${LOOP_FINDING}`;
      if (p.includes('"ranking"')) {
        const l = [...new Set([...p.matchAll(/### Response ([A-J])/g)].map((x) => x[1]))];
        return JSON.stringify({ ranking: l, critiques: Object.fromEntries(l.map((x) => [x, "ok"])) });
      }
      return `opening by ${id}\n\n${LOOP_FINDING}`;
    },
  });
  const mcpDeps = (): McpDeps => ({
    roster: (ids) => { c.roster++; return ids.map(member); },
    doctor: async (ids) => { c.doctor++; return ids.map((memberId) => ({ memberId, ok: true })); },
    readiness: async (ids) => { c.readiness++; return ids.map((memberId) => ({ memberId, tag: "qwen:1", private: false, endpoint: "http://127.0.0.1:11434", daemon: "reachable" as const, install: "installed" as const, ready: true })); },
    save: async () => {}, policyHome: phome, worktree: { launchPath: root, root },
  });
  async function withClient<T>(fn: (call: (name: string, args: unknown) => Promise<any>) => Promise<T>): Promise<T> {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = buildMcpServer(mcpDeps());
    await server.connect(st);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(ct);
    try { return await fn((name, args) => client.callTool({ name, arguments: args as Record<string, unknown> })); } finally { await client.close(); await server.close(); }
  }
  /** A README tool-call fence, with only the named placeholders substituted. */
  const toolCall = (name: string, subs: Record<string, string> = {}) => {
    let body = fence(README, name);
    for (const [k, v] of Object.entries(subs)) body = body.replace(k, v);
    return JSON.parse(body) as { name: string; arguments: Record<string, unknown> };
  };
  const logJson = (id: string) => {
    const words = tokenize(fence(README, "log-json"));
    expect(words.slice(0, 3)).toEqual(["pnpm", "--silent", "council"]);
    return h.run(words.slice(3).map((w) => (w === "abc123def456" ? id : w)));
  };

  beforeEach(() => {
    root = mk("council-loop-repo-"); mbin = mk("council-loop-bin-"); phome = mk("council-loop-pol-");
    symlinkSync(GIT, join(mbin, "git"));
    git(root, "init", "-q", "-b", "main");
    mkdirSync(join(root, "src"));
    sync("const b = 2;");
    git(root, "add", "."); git(root, "commit", "-qm", "base");
    sync("const b = eval(x);");
    h = createHarness();
    savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME; savedOllama = process.env.OLLAMA_HOST;
    process.env.PATH = mbin; process.env.COUNCIL_HOME = h.home; process.env.OLLAMA_HOST = "http://127.0.0.1:11434";
    Object.assign(c, { doctor: 0, readiness: 0, roster: 0, asks: 0 });
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    for (const [k, v] of [["COUNCIL_HOME", savedHome], ["OLLAMA_HOST", savedOllama]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    h.cleanup();
    for (const d of [root, mbin, phome]) rmSync(d, { recursive: true, force: true });
  });

  it("the guarded fence is the preview fence without preview plus requireFingerprint", () => {
    const { preview, ...rest } = toolCall("mcp-review-preview").arguments;
    expect(preview).toBe(true);
    expect(toolCall("mcp-review-guarded").arguments).toEqual({ ...rest, requireFingerprint: "$FINGERPRINT" });
    expect(toolCall("mcp-review-recheck").arguments).toEqual({ runId: "$RUN_ID", findings: [1] });
  });

  it("previews with no calls, runs the guarded review, reads it as JSON and rechecks it", async () => {
    await withClient(async (call) => {
      const pv = await call(toolCall("mcp-review-preview").name, toolCall("mcp-review-preview").arguments);
      expect(pv.isError).toBeFalsy();
      expect(pv.structuredContent).toMatchObject({ status: "ready", callBudget: { maxCalls: 12 } });
      const fingerprint = pv.structuredContent.fingerprint as string;
      expect(fingerprint).toMatch(/^sha256:/);
      expect(c.asks).toBe(0);
      expect(runFiles()).toEqual([]);

      const g = toolCall("mcp-review-guarded", { $FINGERPRINT: fingerprint });
      const rv = await call(g.name, g.arguments);
      expect(rv.isError).toBeFalsy();
      expect(rv.structuredContent.saved).toBe(true);
      expect(c.asks).toBe(7);
      expect(rv.structuredContent.findings[0].id).toBe(1);
      const parent = rv.structuredContent.runId as string;

      const lj = await logJson(parent);
      expect(lj.code).toBe(0);
      expect(lj.stderr).toBe("");
      expect(lj.stdout).toBe(readFileSync(join(h.home, "runs", `${parent}.json`), "utf8") + "\n");
      const rec = JSON.parse(lj.stdout);
      expect(rec.workspace).toBe(root);
      expect(rec.transcript.findingsResultStatus).toBeDefined();

      const parentFiles = runFiles().map((f) => [f, readFileSync(join(h.home, "runs", f), "utf8")]);
      sync(FIXED_LINE);
      const before = c.asks;
      const r = toolCall("mcp-review-recheck", { $RUN_ID: parent });
      const rc = await call(r.name, r.arguments);
      expect(rc.isError).toBeFalsy();
      expect(c.asks - before).toBe(1);
      expect(rc.structuredContent.rows[0]).toMatchObject({ id: 1, status: "resolved" });
      expect(rc.structuredContent.saved).toBe(true);
      expect(runFiles().length).toBe(parentFiles.length + 2); // the child's .json and .md
      for (const [f, text] of parentFiles) expect(readFileSync(join(h.home, "runs", f), "utf8")).toBe(text);

      const child = rc.structuredContent.runId as string;
      const cj = await logJson(child);
      expect(cj.code).toBe(0);
      expect(cj.stdout).toBe(readFileSync(join(h.home, "runs", `${child}.json`), "utf8") + "\n");
      expect(JSON.parse(cj.stdout)).toMatchObject({ kind: "recheck", parentRunId: parent });
    });
  });

  it("noSave on both review requests gives saved: false and a recheck that fails before any probe", async () => {
    await withClient(async (call) => {
      const pw = toolCall("mcp-review-preview");
      const pv = await call(pw.name, { ...pw.arguments, noSave: true });
      expect(pv.structuredContent.status).toBe("ready");
      const g = toolCall("mcp-review-guarded", { $FINGERPRINT: pv.structuredContent.fingerprint });
      const rv = await call(g.name, { ...g.arguments, noSave: true });
      expect(rv.isError).toBeFalsy();
      expect(rv.structuredContent.saved).toBe(false);
      const files = runFiles(), seen = counts();
      const r = toolCall("mcp-review-recheck", { $RUN_ID: rv.structuredContent.runId });
      const rc = await call(r.name, r.arguments);
      expect(rc.isError).toBe(true);
      expect(rc.structuredContent.code).toBe("PARENT_NOT_FOUND");
      expect(counts()).toEqual(seen);
      expect(runFiles()).toEqual(files);
    });
  });

  it("the README keeps the capability table, its readiness definition and the round-5 contract strings", () => {
    const header = "| Surface | Input | Readiness | Persistence | Recheck | Preview/fingerprint | Budget |";
    expect(README.split(header)).toHaveLength(2);
    expect(README).toContain("ordinary readiness");
    for (const s of ["requestedMembers", "usableMembers", "localChecks", "askCouncilBlock", "callBudget", "maxDebateRounds", "findingsResultStatus", "Partial review result", "262,144", "RESULT_TOO_LARGE", "COUNCIL_WEB_SAVE=1", "unset or empty disables"]) expect(README, s).toContain(s);
    expect(README).not.toContain("≥2 required");
  });
});
