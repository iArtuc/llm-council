import { describe, it, expect } from "vitest";
import { buildRunRecord, patchOf, renderRunMarkdown, renderPrMarkdown } from "../src/run-record.js";
import { Transcript } from "../src/types.js";

const baseTranscript: Transcript = {
  runId: "rid-1",
  question: "Ship it?",
  answers: { claude: "yes", codex: "no" },
  states: { claude: "ok", codex: "ok" },
  leaderboard: [{ memberId: "claude", points: 1, firstPlaceVotes: 1 }],
  debateRounds: [],
  chairmanId: "claude",
  verdict: "Ship on Friday.",
  verdictSections: { contention: "timing", dissent: "wait a week" },
  errors: [],
};

describe("buildRunRecord", () => {
  it("assembles a record from a transcript and meta (incl. artifact)", () => {
    const rec = buildRunRecord(baseTranscript, {
      timestamp: "2026-06-17T00:00:00.000Z", mode: "decide", effort: "high",
      members: ["claude", "codex"], artifact: "the doc", parentRunId: "rid-0",
    });
    expect(rec.runId).toBe("rid-1");
    expect(rec.mode).toBe("decide");
    expect(rec.artifact).toBe("the doc");
    expect(rec.parentRunId).toBe("rid-0");
    expect(rec.transcript).toBe(baseTranscript);
  });
});

describe("renderRunMarkdown", () => {
  it("renders verdict + sections without throwing", () => {
    const rec = buildRunRecord(baseTranscript, {
      timestamp: "2026-06-17T00:00:00.000Z", mode: "decide", effort: "high", members: ["claude", "codex"],
    });
    const md = renderRunMarkdown(rec);
    expect(md).toContain("# rid-1");
    expect(md).toContain("Ship on Friday.");
    expect(md).toContain("wait a week");
  });

  it("handles a null verdict without throwing", () => {
    const rec = buildRunRecord(
      { ...baseTranscript, verdict: null, verdictSections: undefined, error: "all members failed" },
      { timestamp: "2026-06-17T00:00:00.000Z", mode: "ask", effort: "medium", members: ["claude"] },
    );
    const md = renderRunMarkdown(rec);
    expect(md).toContain("(no verdict");
  });
});

describe("files source", () => {
  const meta = { timestamp: "2026-06-17T00:00:00.000Z", mode: "review" as const, effort: "high" as const, members: ["claude", "codex"] };
  const src = { kind: "files" as const, files: [{ path: "src/a.ts", bytes: 10, chars: 10 }, { path: "b spec.md", bytes: 9, chars: 7 }] };
  it("is kept, rendered as a manifest, and gives the PR text no diff coverage", () => {
    const rec = buildRunRecord(baseTranscript, { ...meta, artifactSource: src });
    expect(rec.artifactSource).toEqual(src);
    const md = renderRunMarkdown(rec);
    const a = md.indexOf("- artifact: files (2)"), b = md.indexOf('- file: "src/a.ts" (10 bytes, 10 chars)'), c = md.indexOf('- file: "b spec.md" (9 bytes, 7 chars)');
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    const pr = renderPrMarkdown(rec);
    for (const t of ["Files reviewed", "Not reviewed", "### Findings"]) expect(pr).not.toContain(t);
  });
});

describe("artifactSource", () => {
  const src = { kind: "git-diff" as const, selector: "base" as const, base: "main", baseSha: "aaaaaaa1111", headSha: "bbbbbbb2222", paths: ["a.txt"], omitted: { untracked: [], binary: ["b.bin"] } };
  const meta = { timestamp: "2026-06-17T00:00:00.000Z", mode: "review" as const, effort: "high" as const, members: ["claude", "codex"] };
  it("buildRunRecord copies artifactSource only when present", () => {
    expect(buildRunRecord(baseTranscript, { ...meta, artifactSource: src }).artifactSource).toEqual(src);
    expect("artifactSource" in buildRunRecord(baseTranscript, meta)).toBe(false);
  });
  it("renderRunMarkdown shows the git diff source, paths and omissions", () => {
    const md = renderRunMarkdown(buildRunRecord(baseTranscript, { ...meta, artifactSource: src }));
    expect(md).toContain("git diff (base main) aaaaaaa..bbbbbbb");
    expect(md).toContain("a.txt");
    expect(md).toContain("b.bin");
  });
  it("renderRunMarkdown without artifactSource has no git diff text", () => {
    expect(renderRunMarkdown(buildRunRecord(baseTranscript, meta))).not.toContain("git diff");
  });
});

describe("findings rendering", () => {
  const PATCH = [
    "diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " keep", "+risky()", " end",
    "diff --git a/b.txt b/b.txt", "--- a/b.txt", "+++ b/b.txt", "@@ -1 +1 @@", "-x", "+y",
    "diff --git a/c.txt b/c.txt", "--- a/c.txt", "+++ b/c.txt", "@@ -1 +1 @@", "-p", "+q", "",
  ].join("\n");
  const item = { path: "src/a.ts", line: 2, side: "new" as const, severity: "major" as const, title: "Risky", evidence: "risky()", impact: "breaks", fix: "remove it" };
  const rec = (findings?: Transcript["findings"], extra: Partial<Transcript> = {}) =>
    buildRunRecord(
      { ...baseTranscript, ...(findings ? { findings } : {}), ...extra },
      { timestamp: "t", mode: "review", effort: "medium", members: ["claude", "codex"], artifact: PATCH, artifactSource: { kind: "git-diff" as const, selector: "worktree" as const, baseSha: "a".repeat(40), headSha: "b".repeat(40), paths: [], omitted: { untracked: [], binary: [] } } },
    );
  const bad = { finding: {}, reason: "line not in diff" as const };

  it("md lists kept findings and the dropped count", () => {
    const md = renderRunMarkdown(rec({ items: [item], dropped: [bad, bad] }));
    expect(md).toContain("## Findings");
    expect(md).toContain("`src/a.ts:2`");
    expect(md).toContain("Validation rejected 2 proposed findings.");
    expect(md).not.toContain("dropped (not grounded");
    expect(md.indexOf("## Findings")).toBeLessThan(md.indexOf("## Leaderboard"));
  });
  it("md shows parse errors, empty lists, and no json", () => {
    expect(renderRunMarkdown(rec({ items: [], dropped: [], parseError: "no findings block" }))).toContain("Findings unavailable (no findings block).");
    expect(renderRunMarkdown(rec({ items: [], dropped: [] }))).toContain("No findings reported for the captured patch.");
    expect(renderRunMarkdown(rec({ items: [], dropped: [] }))).not.toContain("No findings.");
    expect(renderRunMarkdown(rec({ items: [], dropped: [] }))).not.toContain("None.");
    const md = renderRunMarkdown(rec({ items: [item], dropped: [] }));
    expect(md).not.toContain('"findings"');
    const ask = buildRunRecord(baseTranscript, { timestamp: "t", mode: "ask", effort: "medium", members: ["claude"], artifact: PATCH });
    expect(renderRunMarkdown(ask)).not.toContain("## Findings");
  });
  it("a findings status without a result or source still gets the section in md and PR; non-findings records none", () => {
    const failed = buildRunRecord(
      { ...baseTranscript, verdict: null, verdictSections: undefined, error: "all members failed", findingsResultStatus: "unavailable" },
      { timestamp: "t", mode: "review", effort: "medium", members: ["claude"] },
    );
    expect(renderRunMarkdown(failed)).toContain("## Findings\nFindings unavailable.");
    expect(renderPrMarkdown(failed)).toContain("### Findings\n\nFindings unavailable.");
    const plain = buildRunRecord(baseTranscript, { timestamp: "t", mode: "review", effort: "medium", members: ["claude"] });
    expect(renderRunMarkdown(plain)).not.toContain("Findings");
    expect(renderPrMarkdown(plain)).not.toContain("Findings");
  });
  it("md of a legacy solo git-diff review with no stored result says unavailable", () => {
    const solo = rec(undefined, { outcome: "solo_review", soloReview: { memberId: "codex", text: "ok" }, verdict: null });
    const md = renderRunMarkdown(solo);
    expect(md).toContain("Findings\nFindings unavailable.");
    expect(md.split("Findings unavailable.").length - 1).toBe(1);
  });
  it("md of a git-diff review without findings still shows coverage", () => {
    const md = renderRunMarkdown(rec());
    expect(md).toContain("## Findings\nFindings unavailable.\n\n**Files in diff (findings unavailable):** src/a.ts, b.txt, c.txt");
  });
  it("finding numbers: 1-based saved position in md and PR, even grouped by file", () => {
    const items = [
      { ...item, path: "src/a.ts", line: 2 },
      { ...item, path: "b.txt", line: 1, evidence: "y", severity: "minor" as const },
      { ...item, path: "src/a.ts", line: 2, title: "Other", severity: "nit" as const },
    ];
    const md = renderRunMarkdown(rec({ items, dropped: [] }));
    expect(md.indexOf("- #1 ")).toBeGreaterThan(-1);
    expect(md.indexOf("- #1 ")).toBeLessThan(md.indexOf("- #2 "));
    expect(md.indexOf("- #2 ")).toBeLessThan(md.indexOf("- #3 "));
    const pr = renderPrMarkdown(rec({ items, dropped: [] }));
    const a = pr.slice(pr.indexOf("**src/a.ts**"), pr.indexOf("**b.txt**"));
    expect(a).toContain("- #1 ");
    expect(a).toContain("- #3 ");
    expect(pr.slice(pr.indexOf("**b.txt**"))).toContain("- #2 ");
  });
  it("renders endLine ranges", () => {
    expect(renderRunMarkdown(rec({ items: [{ ...item, endLine: 3 }], dropped: [] }))).toContain("`src/a.ts:2-3`");
  });
  it("renderPrMarkdown", () => {
    const pr = renderPrMarkdown(rec({ items: [item], dropped: [bad] }));
    expect(pr.startsWith("## Council review")).toBe(true);
    expect(pr).toContain("Ship on Friday.");
    expect(pr).toContain("`src/a.ts:2`");
    expect(pr).toContain("fix: remove it");
    expect(pr).toContain("<details>");
    expect(pr).toMatch(/\*\*Files reviewed:\*\*.*src\/a\.ts \(1 finding\).*b\.txt \(0 retained findings\)/);
    expect(pr).toContain("Validation rejected 1 proposed finding.");
  });
  it("renderPrMarkdown without findings", () => {
    const pr = renderPrMarkdown(rec());
    expect(pr).toContain("Ship on Friday.");
    expect(pr).toContain("### Findings\n\nFindings unavailable.");
    expect(pr).not.toContain("Files reviewed");
    expect(pr).toContain("<details>");
  });
  it("renderPrMarkdown: empty and unparsed", () => {
    expect(renderPrMarkdown(rec({ items: [], dropped: [] }))).toContain("No findings reported for the captured patch.");
    expect(renderPrMarkdown(rec({ items: [], dropped: [], parseError: "findings block is not valid JSON" }))).toContain("Findings unavailable (findings block is not valid JSON).");
  });
  it("all-rejected and partial wording, with original numbers kept", () => {
    const one = { ...item, path: "b.txt", line: 1, evidence: "y" };
    const allBad = [renderRunMarkdown(rec({ items: [], dropped: [bad] })), renderPrMarkdown(rec({ items: [], dropped: [bad] }))];
    for (const out of allBad) {
      expect(out).toContain("No grounded findings were retained. Validation rejected 1 proposed finding.");
      expect(out).not.toContain("- #");
      expect(out).not.toContain("No findings reported");
    }
    const pr = renderPrMarkdown(rec({ items: [item, one], dropped: [bad, bad] }));
    expect(pr.indexOf("Validation rejected 2 proposed findings.")).toBeLessThan(pr.indexOf("**src/a.ts**"));
    expect(pr).toContain("- #1 ");
    expect(pr).toContain("- #2 ");
  });
  it("empty review has neither old phrase", () => {
    for (const out of [renderRunMarkdown(rec({ items: [], dropped: [] })), renderPrMarkdown(rec({ items: [], dropped: [] }))]) {
      expect(out).not.toContain("No findings.");
      expect(out).not.toContain("dropped (not grounded");
    }
  });
  it("a legacy record renders like one with the status field set", () => {
    const r = rec({ items: [item], dropped: [bad] });
    const withField = { ...r, transcript: { ...r.transcript, findingsResultStatus: "partially_rejected" as const } };
    expect(renderRunMarkdown(withField)).toBe(renderRunMarkdown(r));
    expect(renderPrMarkdown(withField)).toBe(renderPrMarkdown(r));
  });
});

describe("coverage labels", () => {
  const PATCH = [
    "diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " keep", "+risky()", " end",
    "diff --git a/b.txt b/b.txt", "--- a/b.txt", "+++ b/b.txt", "@@ -1 +1 @@", "-x", "+y",
    "diff --git a/c.txt b/c.txt", "--- a/c.txt", "+++ b/c.txt", "@@ -1 +1 @@", "-p", "+q", "",
  ].join("\n");
  const item = { path: "src/a.ts", line: 2, side: "new" as const, severity: "major" as const, title: "Risky", evidence: "risky()", impact: "breaks" };
  const rec = (findings: Transcript["findings"], omitted?: { untracked: string[]; binary: string[] }) =>
    buildRunRecord({ ...baseTranscript, findings }, {
      timestamp: "t", mode: "review", effort: "medium", members: ["claude"], artifact: PATCH,
      artifactSource: { kind: "git-diff" as const, selector: "worktree" as const, baseSha: "a".repeat(40), headSha: "b".repeat(40), paths: [], omitted: omitted ?? { untracked: [], binary: [] } },
    });
  const lineOf = (md: string, key: string) => md.split("\n").find((l) => l.includes(key));
  const renders = (r: RunRecord) => [renderPrMarkdown(r), renderRunMarkdown(r)];

  it("labels counts, no findings, and per-file drops", () => {
    const r = rec({ items: [item, { ...item, line: 3 }], dropped: [{ finding: { path: "c.txt" }, reason: "line not in diff" }, { finding: { path: "c.txt" }, reason: "bad shape" }] });
    const [pr, md] = renders(r);
    expect(pr).toContain("src/a.ts (2 findings)");
    expect(pr).toContain("b.txt (0 retained findings)");
    expect(pr).toContain("c.txt (0 retained findings; 1 dropped)");
    expect(pr).toContain("Validation rejected 2 proposed findings.");
    expect(pr).not.toContain("clean");
    expect(lineOf(md, "Files reviewed")).toBe(lineOf(pr, "Files reviewed"));
  });
  it("singular finding", () => {
    expect(renderPrMarkdown(rec({ items: [item], dropped: [] }))).toContain("src/a.ts (1 finding)");
  });
  it("parse error lists files without counts", () => {
    const [pr, md] = renders(rec({ items: [], dropped: [], parseError: "no findings block" }));
    for (const out of [pr, md]) {
      expect(out).toContain("**Files in diff (findings unavailable):** src/a.ts, b.txt, c.txt");
      expect(out).not.toContain("Files reviewed");
      expect(out).not.toMatch(/\(0 retained findings[;)]|\(1 finding/);
    }
  });
  it("never labels an omitted binary file as reviewed", () => {
    const bin = ["diff --git a/img.png b/img.png", "index 1..2 100644", "Binary files a/img.png and b/img.png differ", ""].join("\n");
    const r = { ...rec({ items: [], dropped: [] }, { untracked: [], binary: ["img.png"] }), artifact: PATCH + bin };
    const [pr, md] = renders(r);
    for (const out of [pr, md]) {
      expect(lineOf(out, "Files reviewed")).not.toContain("img.png");
      expect(out).toContain("**Not reviewed:** binary img.png");
    }
    const pe = { ...r, transcript: { ...r.transcript, findings: { items: [], dropped: [], parseError: "x" } } };
    expect(lineOf(renderPrMarkdown(pe), "findings unavailable")).not.toContain("img.png");
  });
  it("PR text names the cutoff", () => {
    const r = rec({ items: [], dropped: [] });
    const pr = renderPrMarkdown({ ...r, transcript: { ...r.transcript, cutoffMembers: ["codex"] } });
    expect(pr).toContain("cut off: codex");
  });
  const binZ = ["diff --git a/z b/z", "index 1..2 100644", "Binary files a/z and b/z differ", ""].join("\n");
  it("lists omitted files as not reviewed", () => {
    const [pr, md] = renders({ ...rec({ items: [], dropped: [] }, { untracked: ["x", "y"], binary: ["z"] }), artifact: PATCH + binZ });
    expect(pr).toContain("**Not reviewed:** untracked x, y; binary z");
    expect(lineOf(md, "Not reviewed")).toBe(lineOf(pr, "Not reviewed"));
    expect(md).toContain("No findings reported for the captured patch.");
    expect(md).not.toContain("None.");
  });
  it("lists omitted files in the PR text without a findings block", () => {
    const pr = renderPrMarkdown({ ...rec(undefined, { untracked: ["x"], binary: ["z"] }), artifact: PATCH + binZ });
    expect(pr).toContain("### Findings\n\nFindings unavailable.");
    expect(pr).toContain("**Not reviewed:** untracked x; binary z");
  });
});

describe("quick / deadline in records", () => {
  const meta = { timestamp: "2026-06-17T00:00:00.000Z", mode: "ask" as const, effort: "low" as const, members: ["claude", "codex"] };
  it("renders a quick pass line with the deadline", () => {
    const rec = buildRunRecord({ ...baseTranscript, quick: true }, { ...meta, deadlineSec: 120 });
    expect(rec.deadlineSec).toBe(120);
    expect(renderRunMarkdown(rec)).toContain("- quick pass · deadline: 120s");
  });
  it("renders only the deadline half when not quick", () => {
    const md = renderRunMarkdown(buildRunRecord(baseTranscript, { ...meta, deadlineSec: 90 }));
    expect(md).toContain("- deadline: 90s");
    expect(md).not.toContain("quick");
  });
  it("adds no line for a plain record", () => {
    const md = renderRunMarkdown(buildRunRecord(baseTranscript, meta));
    expect(md).not.toMatch(/quick|deadline/);
  });
});

describe("findingLine old side", () => {
  it("labels old-side anchors", async () => {
    const { findingLine } = await import("../src/run-record.js");
    const f = { path: "a.ts", line: 3, side: "old", severity: "nit", title: "t", evidence: "e", impact: "i" } as const;
    expect(findingLine(f)).toContain("`a.ts:3` (old line)");
    expect(findingLine({ ...f, side: "new" })).not.toContain("old line");
    expect(findingLine({ ...f, impact: "Breaks.", fix: "Do x." })).toContain("— Breaks; fix: Do x.");
  });
});

describe("renderRunMarkdown honesty", () => {
  const meta = { timestamp: "2026-06-17T00:00:00.000Z", mode: "ask" as const, effort: "high" as const, members: ["claude", "codex"] };

  it("labels a single-member answer and drops the Verdict block", () => {
    const t: Transcript = { ...baseTranscript, verdict: null, outcome: "single_member_answer", singleMemberAnswer: { memberId: "claude", text: "lone text" } };
    const md = renderRunMarkdown(buildRunRecord(t, meta));
    expect(md).toContain("## Single-member answer (claude)");
    expect(md).toContain("lone text");
    expect(md).toContain("- outcome: single-member answer (no council verdict)");
    expect(md).not.toContain("## Verdict");
  });

  it("lists skipped members and stage failures under Run warnings; clean runs have none", () => {
    const t: Transcript = { ...baseTranscript, errors: [{ stage: "rank", memberId: "codex", kind: "timeout", message: "idle" }, { stage: "answer", memberId: "x", kind: "cancelled", message: "aborted" }] };
    const md = renderRunMarkdown(buildRunRecord(t, { ...meta, skippedMembers: [{ memberId: "gemini", reason: "not found" }] }));
    expect(md).toContain("## Run warnings");
    expect(md).toContain("- Skipped gemini: not found (install it, or leave it out of --members; see council doctor)");
    expect(md).toContain("- codex failed in rank (timeout): idle");
    expect(md).not.toContain("x failed in answer");
    expect(renderRunMarkdown(buildRunRecord(baseTranscript, meta))).not.toContain("## Run warnings");
  });

  it("renders a legacy record exactly as before", () => {
    const md = renderRunMarkdown(buildRunRecord(baseTranscript, meta));
    expect(md).toBe(
      [
        "# rid-1", "", "- when: 2026-06-17T00:00:00.000Z", "- mode: ask · effort: high", "- members: claude, codex", "",
        "## Question", "Ship it?", "", "## Verdict", "Ship on Friday.", "", "## Points of contention", "timing", "",
        "## Dissent", "wait a week", "", "## Leaderboard", "claude (1.00)", "",
      ].join("\n"),
    );
    expect(buildRunRecord(baseTranscript, meta)).not.toHaveProperty("skippedMembers");
  });
});

describe("solo review rendering", () => {
  const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " keep", "+risky()", " end", ""].join("\n");
  const item = { path: "src/a.ts", line: 2, side: "new" as const, severity: "major" as const, title: "Risky", evidence: "risky()", impact: "breaks" };
  const rec = (findings: NonNullable<Transcript["findings"]>) =>
    buildRunRecord(
      { ...baseTranscript, verdict: null, chairmanId: null, outcome: "solo_review", soloReview: { memberId: "codex", text: "Looks risky." }, findings },
      { timestamp: "t", mode: "review", effort: "medium", members: ["codex"], artifact: PATCH },
    );
  it("PR starts with the plain label and has the one-reviewer footer", () => {
    const pr = renderPrMarkdown(rec({ items: [item], dropped: [] }));
    expect(pr.startsWith("Independent diff review \u00b7 one reviewer (codex)\n")).toBe(true);
    expect(pr).toContain("- #1 ");
    expect(pr).toContain("reviewer: codex (one reviewer, not a council)");
    expect(pr).not.toContain("Council review");
    expect(pr).not.toContain("chair:");
  });
  it("md has the heading, the prose once, no (no verdict", () => {
    const md = renderRunMarkdown(rec({ items: [item], dropped: [] }));
    expect(md).toContain("## Independent diff review \u00b7 one reviewer (codex)");
    expect(md).toContain("- #1 ");
    expect(md.split("Looks risky.").length - 1).toBe(1);
    expect(md).not.toContain("(no verdict");
  });
  it("parse error and empty items render in both", () => {
    for (const r of [rec({ items: [], dropped: [], parseError: "no findings block" })]) {
      expect(renderPrMarkdown(r)).toContain("Findings unavailable (no findings block).");
      expect(renderRunMarkdown(r)).toContain("Findings unavailable (no findings block).");
    }
    const e = rec({ items: [], dropped: [] });
    expect(renderPrMarkdown(e)).toContain("No findings reported for the captured patch.");
    expect(renderRunMarkdown(e)).toContain("No findings reported for the captured patch.");
  });
});

describe("PR contributors and warnings", () => {
  const meta = { timestamp: "t", mode: "review" as const, effort: "medium" as const, members: ["claude", "codex", "gemini", "local-qwen"] };
  const err = (stage: string, memberId: string, kind: string, message: string, extra: object = {}) => ({ stage, memberId, kind, message, ...extra }) as any;
  const mk = (over: Partial<Transcript>, m = meta) =>
    buildRunRecord({
      ...baseTranscript,
      answers: { claude: "a", codex: "b", gemini: "c", "local-qwen": "" },
      leaderboard: [], chairmanId: "codex", verdictSections: undefined,
      ...over,
    }, m);

  it("fallback record lists real contributors and warnings", () => {
    const r = mk({
      rankingFallback: "no_valid_ballots", chairInputMemberIds: ["claude", "codex", "gemini"],
      errors: [err("answer", "local-qwen", "exit", "boom")],
    });
    const pr = renderPrMarkdown({ ...r, skippedMembers: [{ memberId: "gemini-x", reason: "not found" }] });
    expect(pr).toContain("Contributors: claude, codex, gemini");
    expect(pr.split("\n").find((l) => l.includes("<sub>"))).not.toContain("local-qwen");
    expect(pr).toContain("### Warnings");
    expect(pr).toContain("Unranked: no valid peer ballots, so the chair weighed the opening reviews without a ranking; debate was skipped.");
    expect(pr).toContain("local-qwen failed in answer: exited with an error");
    expect(pr).toContain("Skipped gemini-x: not found");
  });

  it("never copies member-provided failure text into PR Markdown, live or saved", () => {
    const secret = "sk-ant-SECRET123 provider said: token=abc";
    const r = mk({
      errors: [
        err("answer", "claude", "exit", `claude exited 1: ${secret}`, { raw: secret }),
        err("rank", "codex", "parse", secret),
        err("rank", "gemini", "invalid", secret),
        err("debate", "gemini", "timeout", secret, { timeoutReason: "no-output" }),
        err("rank", "claude", "timeout", secret, { timeoutReason: "idle" }),
        err("chairman", "codex", "empty", secret),
      ],
    });
    for (const rec of [r, JSON.parse(JSON.stringify(r))]) {
      const pr = renderPrMarkdown(rec);
      expect(pr).not.toContain("SECRET");
      expect(pr).not.toContain("token=");
      expect(pr).toContain("claude failed in answer: exited with an error");
      expect(pr).toContain("codex failed in rank: returned no usable ballot");
      expect(pr).toContain("gemini failed in rank: returned no usable ballot");
      expect(pr).toContain("gemini failed in debate: timed out (no output)");
      expect(pr).toContain("claude failed in rank: timed out (idle)");
      expect(pr).toContain("codex failed in chairman: returned no verdict");
    }
    expect(r.transcript.errors[0].message).toContain(secret);
  });

  it("lists a cutoff member once, not as a failure", () => {
    const pr = renderPrMarkdown(mk({ cutoffMembers: ["codex"], errors: [err("answer", "codex", "timeout", "cut", { timeoutReason: "cutoff" })] }));
    expect(pr.match(/cut off: codex/g)).toHaveLength(1);
    expect(pr).not.toContain("codex failed in answer");
  });

  it("legacy record: leaderboard orders, never adds", () => {
    const r = mk({ leaderboard: [{ memberId: "codex", points: 1, firstPlaceVotes: 1 }, { memberId: "claude", points: 0, firstPlaceVotes: 0 }] }, { ...meta, members: ["claude", "codex", "gemini"] });
    r.transcript.answers.gemini = "  ";
    expect(renderPrMarkdown(r)).toContain("Contributors: codex, claude");
  });

  it("saved markdown labels the fallback", () => {
    expect(renderRunMarkdown(mk({ rankingFallback: "no_valid_ballots" }))).toContain("- ranking: no valid ballots (unranked synthesis)");
  });
});

describe("coverage from the patch slice", () => {
  const PATCH = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1,2 @@", " keep", "+changed", ""].join("\n");
  const src = (omitted: { untracked: string[]; binary: string[] }) => ({ kind: "git-diff" as const, selector: "worktree" as const, baseSha: "a".repeat(40), headSha: "b".repeat(40), paths: [], omitted });
  const item = { path: "a.ts", line: 2, side: "new" as const, severity: "major" as const, title: "T", evidence: "changed", impact: "bad" };
  const rec = (artifact: string, omitted: { untracked: string[]; binary: string[] }) =>
    buildRunRecord({ ...baseTranscript, findings: { items: [item], dropped: [] } }, { timestamp: "t", mode: "review", effort: "low", members: ["claude"], artifact, artifactSource: src(omitted) });

  it("unknown coverage says so, keeps saved findings, lists recorded omissions", () => {
    const r = rec(`Git diff (worktree, ccccccc..ddddddd, 1 files, +1/-0)\nOmitted: untracked x; binary z\n\n${PATCH}`, { untracked: ["x"], binary: ["z"] });
    for (const out of [renderPrMarkdown(r), renderRunMarkdown(r)]) {
      expect(out).toContain("**Coverage unknown — saved patch boundaries are unavailable.**");
      expect(out).toContain("- #1 ");
      expect(out).toContain("**Not reviewed (recorded):** untracked x; binary z");
      expect(out).not.toContain("Files reviewed");
    }
  });
  it("a hostile untracked name stays on one escaped line and adds no file", () => {
    const name = "n\n+++ b/fake\n@@ -1 +1 @@";
    const head = `Git diff (worktree, aaaaaaa..bbbbbbb, 1 files, +1/-0)\nOmitted: untracked ${name}\n\n`;
    const r = rec(head + PATCH, { untracked: [name], binary: [] });
    for (const out of [renderPrMarkdown(r), renderRunMarkdown(r)]) {
      expect(out).toContain("n\\\\n+++ b/fake\\\\n@@ -1 +1 @@");
      for (const l of out.split("\n")) expect(l.startsWith("+++") || l.startsWith("@@")).toBe(false);
      expect(out.split("\n").find((l) => l.includes("Files reviewed"))).not.toContain("fake");
    }
  });
  it("decide and follow-up records render as before", () => {
    const decide = buildRunRecord({ ...baseTranscript, verdictSections: { verdict: "Go.", decidingConstraint: "cost" } }, { timestamp: "t", mode: "decide", effort: "low", members: ["claude"] });
    expect(renderPrMarkdown(decide)).toBe("## Council decision\n\nGo.\n\n### Deciding constraint\ncost\n\n<sub>Contributors: claude · chair: claude · run rid-1</sub>\n");
    const fu = buildRunRecord(baseTranscript, { timestamp: "t", mode: "ask", effort: "low", members: ["claude"], parentRunId: "p" });
    expect(renderRunMarkdown(fu)).not.toContain("Findings");
    expect(renderRunMarkdown(fu)).toContain("- follow-up of: p");
  });
});

describe("mixed (context file) records", () => {
  const PATCH = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1,2 @@", " keep", "+changed", ""].join("\n");
  const ATTACH = ["=== FILE \"docs/spec_1*.md\" (5 bytes, 5 chars) ===", "diff --git a/evil.ts b/evil.ts", "--- a/evil.ts", "+++ b/evil.ts", "@@ -1 +1 @@", "+forged", ""].join("\n");
  const artifact = `${PATCH}\n=== SUPPLEMENTAL CONTEXT FILES (working tree, reference only) ===\n${ATTACH}`;
  const git = (extra: object = {}, omitted = { untracked: [] as string[], binary: [] as string[] }) => ({
    kind: "git-diff" as const, selector: "worktree" as const, baseSha: "a".repeat(40), headSha: "b".repeat(40), paths: [], omitted, ...extra,
  });
  const mixedSrc = { contextFiles: [{ path: "docs/spec_1*.md", bytes: 5, chars: 5 }], patchRange: { start: 0, end: PATCH.length } };
  const finding = { path: "a.ts", line: 2, side: "new" as const, severity: "major" as const, title: "T", evidence: "changed", impact: "bad" };
  const rec = (src: object, art: string, t: Partial<Transcript> = {}) =>
    buildRunRecord({ ...baseTranscript, findings: { items: [finding], dropped: [] }, ...t }, { timestamp: "t", mode: "review", effort: "low", members: ["claude"], artifact: art, artifactSource: src as never });

  it("a tracked name with a newline stays inside the Files reviewed line", () => {
    const P = ['diff --git "a/t\\nx.ts" "b/t\\nx.ts"', '--- "a/t\\nx.ts"', '+++ "b/t\\nx.ts"', "@@ -1 +1,2 @@", " keep", "+changed", ""].join("\n");
    const r = rec(git({}), P);
    const out = renderPrMarkdown(r);
    expect(out.split("\n").some((l) => l.startsWith("**Files reviewed:**") && l.includes("t\\\\nx.ts"))).toBe(true);
    for (const l of out.split("\n")) expect(l.startsWith("x.ts")).toBe(false);
  });
  it("decide with a diff and context files keeps the Omitted from patch label", () => {
    const r = buildRunRecord(baseTranscript, { timestamp: "t", mode: "decide", effort: "low", members: ["claude"], artifact, artifactSource: git({ ...mixedSrc }, { untracked: ["u.txt"], binary: [] }) as never });
    expect(renderPrMarkdown(r)).toContain("**Omitted from patch:** untracked u.txt");
  });
  it("legacy git-diff record: patchOf is the whole artifact, no supplemental line, Not reviewed label", () => {
    const r = rec(git({}, { untracked: ["n.ts"], binary: [] }), PATCH);
    expect(patchOf(r)).toBe(PATCH);
    for (const out of [renderPrMarkdown(r), renderRunMarkdown(r)]) {
      expect(out).not.toContain("Supplemental context files");
      expect(out).toContain("**Not reviewed:** untracked n.ts");
    }
  });
  it("mixed record: coverage from the patch slice only, attachments listed as reference", () => {
    const r = rec(git(mixedSrc), artifact);
    expect(patchOf(r)).toBe(PATCH);
    const pr = renderPrMarkdown(r);
    expect(pr).toContain("**Files reviewed:** a.ts (1 finding)");
    expect(pr).not.toContain("evil.ts");
    expect(pr).toContain("**Supplemental context files (reference only):** docs/spec\\_1\\*.md");
    const md = renderRunMarkdown(r);
    expect(md).toContain("- context file (reference only): docs/spec\\_1\\*.md (5 bytes, 5 chars)");
    expect(md).toContain("**Supplemental context files (reference only):** docs/spec\\_1\\*.md");
    expect(md).not.toContain("evil.ts");
  });
  it("attachment names render as literal one-line text in saved Markdown and PR output", () => {
    const r = rec(git({ ...mixedSrc, contextFiles: [{ path: "design *draft*\n`x`~y~.md", bytes: 1, chars: 1 }] }), artifact);
    const lit = "design \\*draft\\*\\\\n\\`x\\`\\~y\\~.md";
    expect(renderPrMarkdown(r)).toContain(`**Supplemental context files (reference only):** ${lit}`);
    const md = renderRunMarkdown(r);
    expect(md).toContain(`- context file (reference only): ${lit} (1 bytes, 1 chars)`);
    expect(md).toContain(`**Supplemental context files (reference only):** ${lit}`);
    expect(md).not.toContain("draft\\*\n");
  });
  it("mixed record without findings and the solo outcome both carry the line", () => {
    expect(renderPrMarkdown(rec(git(mixedSrc), artifact, { findings: undefined }))).toContain("**Supplemental context files (reference only):** docs/spec");
    const solo = rec(git(mixedSrc), artifact, { outcome: "solo_review", soloReview: { memberId: "codex", text: "ok" }, verdict: null });
    expect(renderPrMarkdown(solo)).toContain("**Supplemental context files (reference only):** docs/spec");
  });
  it("mixed record labels git omissions Omitted from patch", () => {
    const r = rec(git(mixedSrc, { untracked: ["n.ts"], binary: [] }), artifact);
    expect(renderPrMarkdown(r)).toContain("**Omitted from patch:** untracked n.ts");
    expect(renderPrMarkdown(r)).not.toContain("**Not reviewed:**");
  });
});

describe("decide sections", () => {
  const meta = { timestamp: "2026-06-17T00:00:00.000Z", mode: "decide" as const, effort: "high" as const, members: ["claude", "codex"] };
  const legacy: Transcript = {
    ...baseTranscript,
    verdict: "## Verdict\nShip on Friday.\n\n## Points of contention\nLEGACY-P\n\n## Dissent\nLEGACY-D",
    verdictSections: { contention: "LEGACY-P", dissent: "LEGACY-D" },
  };
  const fresh: Transcript = {
    ...baseTranscript,
    verdict: "RAW-REPLY-NOT-RENDERED",
    verdictSections: { verdict: "Hold: wait for VERDICT-BODY", disposition: "hold", decidingConstraint: "CONSTRAINT-BODY", evidenceThatWouldChangeIt: "EVIDENCE-BODY", contention: "CONTENTION-BODY", dissent: "DISSENT-BODY" },
  };
  const once = (s: string, body: string) => expect(s.split(body).length).toBe(2);
  it("saved Markdown shows the five sections once, in order", () => {
    const md = renderRunMarkdown(buildRunRecord(fresh, meta));
    const heads = ["## Verdict", "## Deciding constraint", "## Evidence that would change it", "## Points of contention", "## Dissent"].map((h) => md.indexOf(h));
    expect(heads.every((p, i) => p >= 0 && (i === 0 || p > heads[i - 1]))).toBe(true);
    for (const b of ["VERDICT-BODY", "CONSTRAINT-BODY", "EVIDENCE-BODY", "CONTENTION-BODY", "DISSENT-BODY"]) once(md, b);
    expect(md).not.toContain("RAW-REPLY-NOT-RENDERED");
  });
  it("PR comment: decision heading, open verdict/constraint/evidence, disclosure for the rest", () => {
    const pr = renderPrMarkdown(buildRunRecord(fresh, meta));
    expect(pr.startsWith("## Council decision")).toBe(true);
    const d = pr.indexOf("<details>");
    for (const b of ["VERDICT-BODY", "CONSTRAINT-BODY", "EVIDENCE-BODY"]) expect(pr.indexOf(b)).toBeLessThan(d);
    for (const b of ["CONTENTION-BODY", "DISSENT-BODY"]) expect(pr.indexOf(b)).toBeGreaterThan(d);
    for (const b of ["VERDICT-BODY", "CONSTRAINT-BODY", "EVIDENCE-BODY", "CONTENTION-BODY", "DISSENT-BODY"]) once(pr, b);
    expect(pr).toContain("<sub>Contributors:");
  });
  it("legacy decide fixture renders as before", () => {
    const rec = buildRunRecord(legacy, meta);
    const md = renderRunMarkdown(rec);
    const pr = renderPrMarkdown(rec);
    expect(md).not.toContain("Deciding constraint");
    expect(pr.startsWith("## Council review")).toBe(true);
    expect(md).toMatchInlineSnapshot(`
      "# rid-1

      - when: 2026-06-17T00:00:00.000Z
      - mode: decide · effort: high
      - members: claude, codex

      ## Question
      Ship it?

      ## Verdict
      ## Verdict
      Ship on Friday.

      ## Points of contention
      LEGACY-P

      ## Dissent
      LEGACY-D

      ## Points of contention
      LEGACY-P

      ## Dissent
      LEGACY-D

      ## Leaderboard
      claude (1.00)
      "
    `);
    expect(pr).toMatchInlineSnapshot(`
      "## Council review

      Ship on Friday.

      <details><summary>Contention and dissent</summary>

      ### Points of contention
      LEGACY-P

      ### Dissent
      LEGACY-D

      </details>

      <sub>Contributors: claude, codex · chair: claude · run rid-1</sub>
      "
    `);
  });
});

describe("evidence source", () => {
  const source = {
    kind: "evidence" as const,
    reports: [{ id: "R1", path: "drill.txt", bytes: 10, chars: 10 }, { id: "R2", path: "b.txt", bytes: 7, chars: 5 }],
    criteria: { hold: "Hold: wait", decidingConstraint: "c", evidenceThatWouldChangeIt: "e" },
    snapshot: "whole" as const, omittedContext: [], steering: "is it fast?",
  };
  const t: Transcript = { ...baseTranscript, question: "is it fast?", evidenceAssessment: { ok: true, status: "satisfied", reports: ["R1"], rationale: "7 < 10" } };
  const meta = { timestamp: "2026-06-17T00:00:00.000Z", mode: "decide" as const, effort: "high" as const, members: ["claude"], artifactSource: source };

  it("lets meta.question override the transcript question", () => {
    expect(buildRunRecord(t, { ...meta, question: "parent Q" }).question).toBe("parent Q");
    expect(buildRunRecord(t, meta).question).toBe("is it fast?");
  });

  it("renders report lines in order and the assessment section", () => {
    const md = renderRunMarkdown(buildRunRecord(t, { ...meta, question: "parent Q" }));
    expect(md.indexOf('- report R1: "drill.txt" (10 bytes, 10 chars)')).toBeGreaterThan(-1);
    expect(md.indexOf('- report R1:')).toBeLessThan(md.indexOf('- report R2:'));
    expect(md).toContain("- prior snapshot: whole");
    expect(md).toContain("- steering: is it fast?");
    expect(md).toContain("## Evidence assessment");
    expect(md).toContain("satisfied");
    const bad = renderRunMarkdown(buildRunRecord({ ...t, evidenceAssessment: { ok: false, reason: "no Reports line" } }, meta));
    expect(bad).toContain("no assessment (no Reports line)");
  });
});

describe("recheck child markdown", () => {
  const child = (recheck: object) => ({
    ...buildRunRecord(baseTranscript, { timestamp: "t", mode: "review", effort: "low", members: ["claude"], parentRunId: "P" }),
    kind: "recheck" as const,
    recheck: { baseSha: "a".repeat(40), headSha: null, ids: [1], evidence: "", ...recheck } as any,
  });
  const row = { id: 1, path: "a.ts", title: "T", status: "cant_tell", reason: "why" };
  it("an old child without the new fields renders as before", () => {
    const md = renderRunMarkdown(child({ rows: [row] }));
    expect(md).toContain("- #1 cant_tell a.ts — why");
    expect(md).not.toContain("no model call");
  });
  it("an all-settled child says no model call was made", () => {
    expect(renderRunMarkdown(child({ rows: [row], calls: 0, citationScope: "matched_region_v1" }))).toContain("no model call; all findings settled as cant_tell");
  });
  it("an accepted citation renders its path, line and text", () => {
    const md = renderRunMarkdown(child({ rows: [{ ...row, status: "resolved", cite: { path: "a.ts", line: 6, text: " X3fix " } }], calls: 1 }));
    expect(md).toContain("(cites a.ts:6: X3fix)");
    expect(md).not.toContain("no model call");
  });
});
