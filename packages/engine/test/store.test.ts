import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRunId, validateRunId, saveRun, loadRun, listRuns, listRunSummaries, latestRun, saveEval, summarizeRun } from "../src/adapters/store.js";
import { RunRecord } from "../src/run-record.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "council-test-"));
  process.env.COUNCIL_HOME = home;
});
afterEach(() => {
  delete process.env.COUNCIL_HOME;
  rmSync(home, { recursive: true, force: true });
});

const rec = (runId: string, timestamp: string, verdict = "V"): RunRecord => ({
  runId, timestamp, mode: "ask", effort: "medium", members: ["claude", "codex"],
  question: "Q", transcript: {
    runId, question: "Q", answers: {}, states: {}, leaderboard: [], debateRounds: [],
    chairmanId: "claude", verdict, errors: [],
  },
});

describe("makeRunId / validateRunId", () => {
  it("makeRunId produces a valid, filename-safe id", () => {
    const id = makeRunId();
    expect(validateRunId(id)).toBe(true);
    expect(id).not.toContain("/");
    expect(id).not.toContain(":");
  });
  it("rejects path-traversal ids", () => {
    expect(validateRunId("../../etc/passwd")).toBe(false);
    expect(validateRunId("a/b")).toBe(false);
    expect(validateRunId("..")).toBe(false);
    expect(validateRunId("ok-123_.Z")).toBe(true);
  });
});

describe("saveRun / loadRun / listRuns / latestRun", () => {
  it("round-trips a record and writes a markdown sidecar", async () => {
    const { jsonPath, mdPath } = await saveRun(rec("id-a", "2026-06-17T00:00:01.000Z"));
    expect(jsonPath.endsWith("id-a.json")).toBe(true);
    expect(readFileSync(mdPath, "utf8")).toContain("# id-a");
    const loaded = await loadRun("id-a");
    expect(loaded?.runId).toBe("id-a");
  });

  it("listRuns sorts newest-first and skips corrupt + mismatched files", async () => {
    await saveRun(rec("id-old", "2026-06-17T00:00:01.000Z"));
    await saveRun(rec("id-new", "2026-06-17T00:00:09.000Z"));
    writeFileSync(join(home, "runs", "corrupt.json"), "{not json");
    writeFileSync(join(home, "runs", "mismatch.json"), JSON.stringify(rec("DIFFERENT", "2026-06-17T00:00:05.000Z")));
    const runs = await listRuns();
    expect(runs.map((r) => r.runId)).toEqual(["id-new", "id-old"]);
  });

  it("listRuns marks quick runs only", async () => {
    const q = rec("id-quick", "2026-06-17T00:00:02.000Z");
    await saveRun({ ...q, transcript: { ...q.transcript, quick: true } });
    await saveRun(rec("id-plain", "2026-06-17T00:00:01.000Z"));
    const runs = await listRuns();
    expect(runs.find((r) => r.runId === "id-quick")?.quick).toBe(true);
    expect("quick" in runs.find((r) => r.runId === "id-plain")!).toBe(false);
  });

  it("verdictLine skips markdown headers and shows the first content line", async () => {
    await saveRun(rec("id-md", "2026-06-17T00:00:03.000Z", "## Verdict\nReject the plan.\n\n## Dissent\nNone."));
    const [summary] = await listRuns();
    expect(summary.verdictLine).toBe("Reject the plan.");
  });

  it("loadRun rejects traversal and returns null for missing", async () => {
    await expect(loadRun("../../etc/passwd")).rejects.toThrow();
    expect(await loadRun("nope")).toBeNull();
  });

  it("saveRun fails on a duplicate id (wx)", async () => {
    await saveRun(rec("dup", "2026-06-17T00:00:01.000Z"));
    await expect(saveRun(rec("dup", "2026-06-17T00:00:02.000Z"))).rejects.toThrow();
  });

  it("latestRun returns the newest", async () => {
    await saveRun(rec("id-old", "2026-06-17T00:00:01.000Z"));
    await saveRun(rec("id-new", "2026-06-17T00:00:09.000Z"));
    expect((await latestRun())?.runId).toBe("id-new");
  });
});

describe("latestRun filter", () => {
  it("returns the newest record the filter accepts", async () => {
    await saveRun({ ...rec("r1", "2026-06-17T00:00:01.000Z"), workspace: "/A" });
    await saveRun({ ...rec("r2", "2026-06-17T00:00:02.000Z"), workspace: "/B" });
    await saveRun(rec("r3", "2026-06-17T00:00:03.000Z"));
    expect((await latestRun((r) => r.workspace === "/A"))?.runId).toBe("r1");
    expect((await latestRun())?.runId).toBe("r3");
  });
});

describe("saveEval", () => {
  it("writes results.json and report.md under COUNCIL_HOME/evals/<id> with 0600", async () => {
    const { statSync } = await import("node:fs");
    const { dir } = await saveEval("e1", { a: 1 }, "# r\n");
    expect(dir).toBe(join(home, "evals", "e1"));
    expect(JSON.parse(readFileSync(join(dir, "results.json"), "utf8"))).toEqual({ a: 1 });
    expect(readFileSync(join(dir, "report.md"), "utf8")).toBe("# r\n");
    expect(statSync(join(dir, "report.md")).mode & 0o777).toBe(0o600);
    await expect(saveEval("../x", {}, "")).rejects.toThrow(/invalid/);
  });
});

describe("artifactSource persistence", () => {
  it("round-trips artifactSource and still loads old records without it", async () => {
    const src = { kind: "git-diff" as const, selector: "staged" as const, baseSha: "a1", headSha: "b2", paths: [], omitted: { untracked: ["n.txt"], binary: [] } };
    await saveRun({ ...rec("rid-src", "2026-01-01T00:00:00Z"), artifactSource: src });
    expect((await loadRun("rid-src"))?.artifactSource).toEqual(src);
    await saveRun(rec("rid-old", "2026-01-02T00:00:00Z"));
    const old = await loadRun("rid-old");
    expect(old?.runId).toBe("rid-old");
    expect(old?.artifactSource).toBeUndefined();
  });
});

describe("single-member and listRunSummaries", () => {
  it("listRuns labels a single-member run with the answer's first line", async () => {
    const r = rec("s1", "2026-01-01T00:00:00.000Z");
    r.transcript = { ...r.transcript, verdict: null, outcome: "single_member_answer", singleMemberAnswer: { memberId: "claude", text: "\nlone answer\nmore" } };
    await saveRun(r);
    const [row] = await listRuns();
    expect(row.singleMember).toBe("claude");
    expect(row.verdictLine).toBe("lone answer");
  });

  it("listRunSummaries matches records as read, keeps only summaries, newest first, run id descending on ties", async () => {
    await saveRun(rec("a", "2026-01-01T00:00:00.000Z"));
    await saveRun(rec("b", "2026-01-01T00:00:00.000Z"));
    await saveRun(rec("c", "2026-02-01T00:00:00.000Z"));
    await saveRun(rec("d", "2026-03-01T00:00:00.000Z", "skip me"));
    writeFileSync(join(home, "runs", "bad.json"), "{nope");
    const rows = await listRunSummaries((r) => r.transcript.verdict !== "skip me");
    expect(rows.map((r) => r.runId)).toEqual(["c", "b", "a"]);
    expect(rows.every((r) => !("transcript" in r))).toBe(true);
    expect((await listRunSummaries()).map((r) => r.runId)).toEqual(["d", "c", "b", "a"]);
  });
});

describe("recheck records", () => {
  it("skips a recheck record whose payload is malformed, keeps a well-formed one", async () => {
    const good = { ...rec("g", "2026-01-01T00:00:00.000Z"), kind: "recheck" as const, parentRunId: "p", recheck: { baseSha: "b", headSha: null, ids: [1], evidence: "", rows: [{ id: 1, path: "a.ts", title: "T", status: "resolved" as const, reason: "r" }] } };
    await saveRun(good);
    const bad = (id: string, recheck: unknown) => writeFileSync(join(home, "runs", `${id}.json`), JSON.stringify({ ...rec(id, "2026-01-02T00:00:00.000Z"), kind: "recheck", parentRunId: "p", recheck }));
    bad("x1", {});
    bad("x2", { ...good.recheck, rows: [null] });
    bad("x3", { ...good.recheck, rows: [{ id: 1, path: "a.ts", title: "T", status: "resolved" }] });
    bad("x4", undefined);
    expect((await listRunSummaries()).map((r) => r.runId)).toEqual(["g"]);
    expect(await loadRun("x1")).toBeNull();
    expect((await loadRun("g"))?.recheck?.rows).toHaveLength(1);
  });
});

describe("summarizeRun solo review", () => {
  it("tags the reviewer and uses the first prose line", () => {
    const r = rec("solo1", "2026-01-01T00:00:00.000Z");
    r.transcript = { ...r.transcript, verdict: null, chairmanId: null, outcome: "solo_review", soloReview: { memberId: "codex", text: "First line.\nSecond." } };
    const s = summarizeRun(r);
    expect(s.soloReviewer).toBe("codex");
    expect(s.verdictLine).toBe("First line.");
    expect(s.singleMember).toBeUndefined();
  });
});
