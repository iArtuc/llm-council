import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRunRecord, saveRun, Transcript } from "@council/engine";
import { createHarness, MainHarness } from "./helpers/main-harness.js";

let h: MainHarness;
let home: string;
const council = async (args: string[]) => { const r = await h.run(args); return { ...r, status: r.code }; };

const transcript = (runId: string, question: string, over: Partial<Transcript> = {}): Transcript => ({
  runId, question, answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [], ...over,
});

beforeAll(async () => {
  h = createHarness();
  home = h.home;
  process.env.COUNCIL_HOME = home;
  const meta = (day: number) => ({ timestamp: `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`, mode: "ask" as const, effort: "low" as const, members: ["claude", "codex"] });
  for (let d = 1; d <= 8; d++) await saveRun(buildRunRecord(transcript(`run-${d}`, d % 2 ? "about a zebra" : "about a horse"), meta(d)));
  await saveRun(buildRunRecord(transcript("run-9", "solo", { verdict: null, outcome: "single_member_answer", singleMemberAnswer: { memberId: "claude", text: "alone" } }), meta(9)));
  delete process.env.COUNCIL_HOME;
});
afterAll(() => h.cleanup());

describe("council log filters", () => {
  it("--search --limit prints only matching rows", async () => {
    const r = await council(["log", "--search", "zebra", "--limit", "2"]);
    expect(r.status).toBe(0);
    const rows = r.stdout.trim().split("\n");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("run-7");
    expect(rows[1]).toContain("run-5");
  });
  it("no match prints no matching saved runs", async () => {
    const r = await council(["log", "--search", "nomatch"]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("no matching saved runs");
  });
  it("bad or misplaced filters exit 2", async () => {
    for (const a of [["log", "--since", "yesterday"], ["log", "--since", "2026-02-30"], ["log", "--since", "0d"], ["log", "--limit", "0"], ["log", "--limit", "x"], ["log", "--search"], ["log", "run-1", "--search", "x"], ["q", "--search", "x"]]) {
      expect((await council(a)).status, a.join(" ")).toBe(2);
    }
  });
  it("log <runId> still shows that run, and a single-member row says so", async () => {
    const one = await council(["log", "run-1"]);
    expect(one.status).toBe(0);
    expect(one.stdout).toContain("# run-1");
    expect((await council(["log"])).stdout).toContain("single-member (claude)");
  });
});

describe("council log <id> --json", () => {
  const meta = { timestamp: "2026-12-10T00:00:00.000Z", mode: "review" as const, effort: "low" as const, members: ["claude", "codex"] };
  const runsDir = () => join(home, "runs");
  const snapshot = () => readdirSync(runsDir()).sort().map((f) => `${f}:${statSync(join(runsDir(), f)).mtimeMs}:${statSync(join(runsDir(), f)).isDirectory() ? "dir" : readFileSync(join(runsDir(), f), "utf8")}`);
  const writeRaw = (id: string, body: unknown) => writeFileSync(join(runsDir(), `${id}.json`), typeof body === "string" ? body : JSON.stringify(body, null, 2), { mode: 0o600 });
  const pretty = (id: string) => JSON.stringify(JSON.parse(readFileSync(join(runsDir(), `${id}.json`), "utf8")), null, 2) + "\n";
  const exact = async (id: string) => {
    const before = snapshot();
    const r = await council(["log", id, "--json"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(readFileSync(join(runsDir(), `${id}.json`), "utf8") + "\n");
    expect(r.stdout).toBe(pretty(id));
    expect(snapshot()).toEqual(before);
    return JSON.parse(r.stdout);
  };
  const fails = async (argv: string[], code: number, stderr?: string) => {
    const before = snapshot();
    const r = await council(argv);
    expect(r.status, argv.join(" ")).toBe(code);
    expect(r.stdout, argv.join(" ")).toBe("");
    if (stderr !== undefined) expect(r.stderr).toContain(stderr);
    expect(snapshot(), argv.join(" ")).toEqual(before);
  };

  beforeAll(async () => {
    process.env.COUNCIL_HOME = home;
    try {
      const full = buildRunRecord(transcript("j-new", "q", { findings: { items: [], dropped: [] }, findingsResultStatus: "empty" }),
        { ...meta, skippedMembers: [{ memberId: "gemini", reason: "not installed" }], workspace: "/tmp/ws", artifactSource: { kind: "git-diff", selector: "worktree", baseSha: "a".repeat(40), headSha: "b".repeat(40), paths: [], omitted: { untracked: [], binary: [] } } as any });
      await saveRun(full);
      await saveRun(buildRunRecord(transcript("j-fail", "q", { verdict: null, error: "all members failed", outcome: "failed" }), meta));
      await saveRun(buildRunRecord(transcript("j-parent", "q"), meta));
    } finally { delete process.env.COUNCIL_HOME; }
    writeRaw("j-legacy", { runId: "j-legacy", timestamp: "2026-01-01T00:00:00.000Z", mode: "ask", effort: "low", members: ["claude"], question: "old", transcript: { runId: "j-legacy", question: "old", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: "claude", verdict: "V", errors: [] }, futureField: { x: 1 } });
    writeRaw("j-child", { ...JSON.parse(readFileSync(join(runsDir(), "j-fail.json"), "utf8")), runId: "j-child", kind: "recheck", parentRunId: "j-parent", recheck: { baseSha: "b", headSha: null, ids: [1], evidence: "", rows: [{ id: 1, path: "a.ts", title: "T", status: "resolved", reason: "r" }] } });
    writeRaw("j-bad", "{not json");
    writeRaw("j-other", { ...JSON.parse(readFileSync(join(runsDir(), "j-fail.json"), "utf8")), runId: "someone-else" });
    mkdirSync(join(runsDir(), "j-dir.json"));
  });

  it("prints a new record byte-exact with workspace, artifactSource and skipped members", async () => {
    const j = await exact("j-new");
    expect(j).toMatchObject({ workspace: "/tmp/ws", artifactSource: { kind: "git-diff" } });
    expect(j.skippedMembers).toHaveLength(1);
    expect(j.transcript.findingsResultStatus).toBe("empty");
  });
  it("prints a legacy record with its unknown field", async () => {
    expect((await exact("j-legacy")).futureField).toEqual({ x: 1 });
  });
  it("prints a failed run without a verdict", async () => {
    expect((await exact("j-fail")).transcript.verdict).toBeNull();
  });
  it("prints a recheck child with kind, parentRunId and recheck", async () => {
    expect(await exact("j-child")).toMatchObject({ kind: "recheck", parentRunId: "j-parent", recheck: { rows: [{ id: 1 }] } });
  });
  it("missing, malformed and mismatched records exit 1 with no stdout", async () => {
    for (const id of ["j-missing", "j-bad", "j-other"]) await fails(["log", id, "--json"], 1, `no such run: ${id}`);
  });
  it("an unreadable record exits 1", async () => {
    await fails(["log", "j-dir", "--json"], 1, "could not read saved run: j-dir");
  });
  it("no id, extra words and invalid ids exit 2", async () => {
    for (const a of [["log", "--json"], ["log", "a", "b", "--json"], ["log", "../x", "--json"], ["log", "a/b", "--json"]]) await fails(a, 2);
  });
  it("--format pr conflicts in either order", async () => {
    await fails(["log", "j-new", "--json", "--format", "pr"], 2, "--format pr cannot be combined with --json");
    await fails(["log", "j-new", "--format", "pr", "--json"], 2, "--format pr cannot be combined with --json");
  });
  it("log <id> without --json is still Markdown and bare log still lists", async () => {
    expect((await council(["log", "j-new"])).stdout).toContain("# j-new");
    expect((await council(["log"])).stdout).toContain("run-9");
  });
});
