import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockMember, MemberError } from "@council/engine";
import { parseArgs } from "../src/args.js";
import { runCommand, RunDeps } from "../src/run.js";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

const GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

let repo: string, bin: string, home: string, mh: MainHarness;
let savedPath: string | undefined, savedHome: string | undefined;
const git = (...a: string[]) =>
  execFileSync(GIT, ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
const write = (f: string, c: string) => { mkdirSync(join(repo, f, ".."), { recursive: true }); writeFileSync(join(repo, f), c); };

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "council-pr-repo-"));
  bin = mkdtempSync(join(tmpdir(), "council-pr-bin-"));
  home = mkdtempSync(join(tmpdir(), "council-pr-home-"));
  mh = createHarness();
  symlinkSync(GIT, join(bin, "git"));
  git("init", "-q", "-b", "main");
  write("src/a.ts", "keep\nend\n");
  write("b.txt", "b\n");
  git("add", ".");
  git("commit", "-qm", "i");
  write("src/a.ts", "keep\nconst risky = eval(x);\nend\n");
  write("b.txt", "b\nmore\n");
  savedPath = process.env.PATH; savedHome = process.env.COUNCIL_HOME;
  process.env.PATH = bin; process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.COUNCIL_HOME; else process.env.COUNCIL_HOME = savedHome;
  for (const d of [repo, bin, home]) rmSync(d, { recursive: true, force: true });
  mh.cleanup();
});

const SECTIONS = "## Verdict\nShip with care.\n\n## Points of contention\nNone.\n\n## Dissent\nNone.";
const finding = (o: object = {}) => ({ path: "src/a.ts", line: 2, side: "new", severity: "major", title: "eval use", evidence: "eval(x)", impact: "code injection", ...o });
const block = (items: object[]) => "\n\n```json\n" + JSON.stringify({ findings: items }) + "\n```";

function harness(chairReply: string | null, fail = false, failChair = false) {
  let o = "", e = "", calls = 0;
  const deps: RunDeps = {
    roster: (ids) => ids.map((id) => mockMember({
      id,
      respond: (prompt) => {
        calls++;
        if (fail) throw new MemberError(id, "exit", "boom");
        if (failChair && prompt.includes("chairman")) throw new MemberError(id, "exit", "chair boom");
        if (prompt.includes('"findings"') || prompt.includes("chairman")) return chairReply ?? SECTIONS;
        return `answer from ${id}`;
      },
    })),
    doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
    cwd: repo,
    out: (s) => { o += s + "\n"; },
    err: (s) => { e += s + "\n"; },
  };
  return { deps, out: () => o, err: () => e, calls: () => calls };
}
const PR = ["review", "--diff", "--format", "pr", "--members", "claude,codex", "--rounds", "0"];

// main() in-process, in the repo, with the same store home the run was saved to.
const entry = (args: string[]) => mh.run(args, { cwd: repo, path: bin, env: { COUNCIL_HOME: home, HOME: home } });

describe("council review --diff --format pr", () => {
  it("prints only PR Markdown on stdout, saves findings, and `log --format pr` reproduces it", async () => {
    const h = harness(SECTIONS + block([finding(), finding({ line: 99, title: "bogus" })]));
    expect(await runCommand(parseArgs(PR), h.deps)).toBe(0);
    const out = h.out();
    expect(out.startsWith("## Council review")).toBe(true);
    expect(out).toMatch(/`src\/a\.ts:2`/);
    expect(out).toContain("<details>");
    expect(out).toMatch(/Files reviewed:\*\* .*src\/a\.ts \(1 finding; 1 dropped\)/);
    expect(out).toMatch(/Files reviewed:\*\* .*b\.txt \(0 retained findings\)/);
    expect(out).toContain("<summary>Contention and dissent</summary>");
    expect(out).not.toMatch(/^## Points of contention/m);
    expect(out).not.toContain("===");
    expect(out).not.toContain("· done:");
    expect(out).not.toContain("── usage ──");
    expect(h.err()).toContain("=== answer ===");
    const file = join(home, "pr-comment.md");
    writeFileSync(file, out);
    const written = readFileSync(file, "utf8");
    expect(written).toContain("## Council review");
    expect(written).toMatch(/`src\/a\.ts:2`/);
    expect(written).toContain("<details>");

    const runs = readdirSync(join(home, "runs"));
    const runId = runs.find((f) => f.endsWith(".json"))!.replace(/\.json$/, "");
    const md = readFileSync(join(home, "runs", `${runId}.md`), "utf8");
    expect(md).toContain("## Findings");
    expect(md).toMatch(/`src\/a\.ts:2`/);
    expect(md).toContain("Validation rejected 1 proposed finding.");
    const rec = JSON.parse(readFileSync(join(home, "runs", `${runId}.json`), "utf8"));
    expect(rec.transcript.findings.items).toHaveLength(1);
    expect(rec.transcript.chairmanRaw).toContain('"findings"');
    expect(rec.transcript.verdict).not.toContain('"findings"');

    const log = await entry(["log", runId, "--format", "pr"]);
    expect(log.code).toBe(0);
    expect(log.stdout.replace(/\n$/, "")).toBe(out.replace(/\n$/, ""));
  });

  it("keeps a hostile untracked name on one escaped Not reviewed line, out of Files reviewed", async () => {
    write("u\n+++ bfake\n@@ -1 +1 @@", "n\n");
    const h = harness(SECTIONS + block([finding()]));
    expect(await runCommand(parseArgs(PR), h.deps)).toBe(0);
    const runId = readdirSync(join(home, "runs")).find((f) => f.endsWith(".json"))!.replace(/\.json$/, "");
    const log = await entry(["log", runId, "--format", "pr"]);
    expect(log.code).toBe(0);
    const lines = log.stdout.split("\n");
    expect(lines.filter((l) => l.startsWith("**Files reviewed:**"))).toHaveLength(1);
    const reviewed = lines.find((l) => l.startsWith("**Files reviewed:**"))!;
    expect(reviewed).toContain("src/a.ts");
    expect(reviewed).toContain("b.txt");
    expect(reviewed).not.toContain("fake");
    const nr = lines.filter((l) => l.startsWith("**Not reviewed:**"));
    expect(nr).toEqual(["**Not reviewed:** untracked u\\\\n+++ bfake\\\\n@@ -1 +1 @@"]);
    expect(log.stdout.split("fake").length - 1).toBe(1);
    for (const l of lines) expect(l.startsWith("+++") || l.startsWith("@@")).toBe(false);
  });

  it("numbers findings #1 for src/a.ts:2 in text output, PR output and the saved md", async () => {
    const reply = SECTIONS + block([finding()]);
    const text = harness(reply);
    expect(await runCommand(parseArgs(["review", "--diff", "--members", "claude,codex", "--rounds", "0"]), text.deps)).toBe(0);
    expect(text.out()).toContain("- #1 **major** `src/a.ts:2`");
    const pr = harness(reply);
    expect(await runCommand(parseArgs(PR), pr.deps)).toBe(0);
    expect(pr.out()).toContain("- #1 **major** `src/a.ts:2`");
    for (const f of readdirSync(join(home, "runs")).filter((x) => x.endsWith(".md"))) {
      expect(readFileSync(join(home, "runs", f), "utf8")).toContain("- #1 **major** `src/a.ts:2`");
    }
  });

  it("shows findings-unavailable when the findings block cannot be parsed, in stdout, log and saved md", async () => {
    const h = harness(SECTIONS + "\n\n```json\n{ not json\n```");
    expect(await runCommand(parseArgs(PR), h.deps)).toBe(0);
    const file = join(home, "pr-comment.md");
    writeFileSync(file, h.out());
    const line = readFileSync(file, "utf8").split("\n").find((l) => l.includes("Files in diff (findings unavailable)"))!;
    expect(line).toContain("src/a.ts");
    expect(line).toContain("b.txt");
    const runId = readdirSync(join(home, "runs")).find((f) => f.endsWith(".json"))!.replace(/\.json$/, "");
    expect(readFileSync(join(home, "runs", `${runId}.md`), "utf8")).toContain(line);
    expect((await entry(["log", runId, "--format", "pr"])).stdout).toContain(line);
  });

  it("returns 1 with nothing on stdout when there is no verdict", async () => {
    const h = harness(null, true);
    expect(await runCommand(parseArgs(PR), h.deps)).toBe(1);
    expect(h.out()).toBe("");
    expect(h.err()).toContain("no usable answers from any member");
  });

  it("returns 3 with nothing on stdout when answers exist but the chair failed", async () => {
    const h = harness(null, false, true);
    expect(await runCommand(parseArgs(PR), h.deps)).toBe(3);
    expect(h.out()).toBe("");
    expect(h.err()).toContain("── no verdict:");
  });

  it("rejects --format pr with --json (exit 2, empty stdout)", async () => {
    const r = await entry([...PR, "--json"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
  });

  it("text mode shows findings after the verdict, or why there are none", async () => {
    const a = harness(SECTIONS + block([finding()]));
    await runCommand(parseArgs(["review", "--diff", "--members", "claude,codex", "--rounds", "0", "--no-save"]), a.deps);
    expect(a.out()).toContain("Ship with care.");
    expect(a.out()).toMatch(/Findings\n.*`src\/a\.ts:2`/);
    const b = harness(null);
    await runCommand(parseArgs(["review", "--diff", "--members", "claude,codex", "--rounds", "0", "--no-save"]), b.deps);
    expect(b.out()).toContain("Findings\nFindings unavailable (no findings block).");
    expect(b.out()).not.toContain("none parsed");
  });

  it("text mode: partial result prints the sentence before the rows; a failed chair says unavailable", async () => {
    const a = harness(SECTIONS + block([finding(), finding({ line: 99 })]));
    await runCommand(parseArgs(["review", "--diff", "--members", "claude,codex", "--rounds", "0", "--no-save"]), a.deps);
    expect(a.out()).toMatch(/Findings\nValidation rejected 1 proposed finding\.\n\n- #1 /);
    const c = harness(null, false, true);
    expect(await runCommand(parseArgs(["review", "--diff", "--members", "claude,codex", "--rounds", "0", "--no-save"]), c.deps)).toBe(3);
    expect(c.out()).toContain("\nFindings\nFindings unavailable.");
  });

  it("text mode prints Findings right after the answer or explanation, before usage", async () => {
    const run = async (failIds: string[], failChair: boolean) => {
      let all = "";
      const deps: RunDeps = {
        roster: (ids) => ids.map((id) => mockMember({
          id,
          respond: (prompt) => {
            if (failIds.includes(id) || (failChair && prompt.includes("chairman"))) throw new MemberError(id, "exit", "boom");
            return `answer from ${id}`;
          },
        })),
        doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })),
        cwd: repo,
        out: (s) => { all += s + "\n"; },
        err: (s) => { all += s + "\n"; },
      };
      await runCommand(parseArgs(["review", "--diff", "--members", "claude,codex", "--rounds", "0", "--no-save"]), deps);
      return all;
    };
    const cases: [string, string][] = [
      [await run(["codex"], false), "Single-member answer (claude)"],
      [await run([], true), "── no verdict:"],
      [await run(["claude", "codex"], false), "Council failed:"],
    ];
    for (const [all, lead] of cases) {
      const a = all.indexOf(lead), f = all.indexOf("\nFindings\nFindings unavailable."), u = all.indexOf("── usage ──");
      expect(a, lead).toBeGreaterThanOrEqual(0);
      expect(f, lead).toBeGreaterThan(a);
      expect(u, lead).toBeGreaterThan(f);
    }
  });

  it("--json stays one document and carries findingsResultStatus beside findings", async () => {
    const h = harness(SECTIONS + block([finding()]));
    expect(await runCommand(parseArgs(["review", "--diff", "--json", "--members", "claude,codex", "--rounds", "0", "--no-save"]), h.deps)).toBe(0);
    const doc = JSON.parse(h.out());
    expect(doc.findingsResultStatus).toBe("retained");
    expect(doc.findings.items).toHaveLength(1);
  });

  it("see it run: distinguishes empty from rejected findings", async () => {
    const args = ["review", "--diff", "--quick", "--members", "claude,codex", "--chairman", "claude", "--format", "pr"];
    const cases: Array<[string, string, string]> = [
      [block([]), "No findings reported for the captured patch.", "empty"],
      [block([finding({ line: 99 })]), "No grounded findings were retained. Validation rejected 1 proposed finding.", "all_rejected"],
    ];
    for (const [reply, sentence, status] of cases) {
      rmSync(join(home, "runs"), { recursive: true, force: true });
      const h = harness(SECTIONS + reply);
      expect(await runCommand(parseArgs(args), h.deps)).toBe(0);
      expect(h.calls()).toBe(3);
      expect(h.out()).toContain(sentence);
      const runId = readdirSync(join(home, "runs")).find((f) => f.endsWith(".json"))!.replace(/\.json$/, "");
      expect(JSON.parse(readFileSync(join(home, "runs", `${runId}.json`), "utf8")).transcript.findingsResultStatus).toBe(status);
      const log = await entry(["log", runId, "--format", "pr"]);
      expect(log.stdout.replace(/\n$/, "")).toBe(h.out().replace(/\n$/, ""));
      expect(h.calls()).toBe(3);
    }
  });
});
