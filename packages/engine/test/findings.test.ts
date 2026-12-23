import { describe, it, expect } from "vitest";
import { parseUnifiedDiff, validateFindings, extractFindings, unquoteGitPath, classifyFindingsResult, findingsStatusSentence } from "../src/findings.js";

export const PATCH = [
  "From 1234abcd Mon Sep 17 00:00:00 2001",
  "Subject: [PATCH] things",
  "",
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,4 +1,5 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " const d = 5;",
  " const e = 6;",
  "@@ -10,3 +11,3 @@",
  " x1",
  "-x2",
  "+x2changed",
  " x3",
  "diff --git a/old.ts b/new.ts",
  "similarity index 90%",
  "rename from old.ts",
  "rename to new.ts",
  "--- a/old.ts",
  "+++ b/new.ts",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-gone",
  "+here",
  "diff --git a/nonl.txt b/nonl.txt",
  "--- a/nonl.txt",
  "+++ b/nonl.txt",
  "@@ -1,2 +1,2 @@",
  " one",
  "-two",
  "\\ No newline at end of file",
  "+three",
  "\\ No newline at end of file",
  "diff --git a/dead.ts b/dead.ts",
  "deleted file mode 100644",
  "--- a/dead.ts",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-d1",
  "-d2",
  "diff --git a/img.png b/img.png",
  "Binary files a/img.png and b/img.png differ",
  "",
].join("\n");

const files = parseUnifiedDiff(PATCH);
const f = (o: Record<string, unknown> = {}) => ({
  path: "src/a.ts", line: 3, side: "new", severity: "major", title: "T", evidence: "const c = 4;", impact: "I", ...o,
});
const v = (raw: unknown[]) => validateFindings(raw, files);

describe("parseUnifiedDiff", () => {
  it("numbers lines per hunk and side", () => {
    const a = files.find((x) => x.path === "src/a.ts")!;
    expect(a.hunks).toHaveLength(2);
    const nums = a.hunks[0].lines.map((l) => [l.old, l.new]);
    expect(nums).toEqual([[1, 1], [2, undefined], [undefined, 2], [undefined, 3], [3, 4], [4, 5]]);
    expect(a.hunks[1].lines.map((l) => [l.old, l.new])).toEqual([[10, 11], [11, undefined], [undefined, 12], [12, 13]]);
    expect(a.hunks[0].lines[2].text).toBe("const b = 3;");
  });
  it("skips no-newline markers", () => {
    const n = files.find((x) => x.path === "nonl.txt")!;
    expect(n.hunks[0].lines.map((l) => [l.old, l.new])).toEqual([[1, 1], [2, undefined], [undefined, 2]]);
  });
  it("handles rename, delete, binary", () => {
    const r = files.find((x) => x.path === "new.ts")!;
    expect(r.oldPath).toBe("old.ts");
    expect(files.find((x) => x.path === "dead.ts")!.hunks[0].lines.map((l) => l.old)).toEqual([1, 2]);
    expect(files.find((x) => x.path === "img.png")!.hunks).toEqual([]);
  });
  it("hunk header with no count means 1", () => {
    const d = parseUnifiedDiff("diff --git a/z b/z\n--- a/z\n+++ b/z\n@@ -3 +3 @@\n-a\n+b\n");
    expect(d[0].hunks[0].lines.map((l) => [l.old, l.new])).toEqual([[3, undefined], [undefined, 3]]);
  });
  it("no diff --git line gives []", () => {
    expect(parseUnifiedDiff("hello\n+x")).toEqual([]);
  });
});

describe("validateFindings", () => {
  it("keeps a correct finding", () => {
    const r = v([f()]);
    expect(r.items).toEqual([f()]);
    expect(r.dropped).toEqual([]);
  });
  it("corrects a line off by 2, drops off by 4", () => {
    expect(v([f({ line: 5 })]).items[0].line).toBe(3);
    const r = v([f({ line: 7, path: "src/a.ts", evidence: "const c = 4;" })]);
    // new line 7 is not in any hunk
    expect(r.dropped[0].reason).toBe("line not in diff");
    const far = parseUnifiedDiff(["diff --git a/q b/q", "--- a/q", "+++ b/q", "@@ -1,6 +1,6 @@", " l1", " l2", " l3", " l4", " l5", " l6", ""].join("\n"));
    expect(validateFindings([f({ path: "q", line: 5, evidence: "l1" })], far).dropped[0].reason).toBe("evidence not found");
    expect(validateFindings([f({ path: "q", line: 4, evidence: "l1" })], far).items[0].line).toBe(1);
  });
  it("drops bad paths, lines, evidence", () => {
    expect(v([f({ path: "nope.ts" })]).dropped[0].reason).toBe("unknown path");
    expect(v([f({ line: 99 })]).dropped[0].reason).toBe("line not in diff");
    expect(v([f({ evidence: "absent text" })]).dropped[0].reason).toBe("evidence not found");
  });
  it("drops bad shapes", () => {
    const r = v([f({ severity: "huge" }), f({ line: 0 }), f({ line: 2.5 }), f({ impact: undefined }), 7]);
    expect(r.dropped.map((d) => d.reason)).toEqual(Array(5).fill("bad shape"));
  });
  it("checks endLine", () => {
    expect(v([f({ endLine: 2 })]).dropped[0].reason).toBe("line not in diff");
    expect(v([f({ endLine: 12 })]).dropped[0].reason).toBe("line not in diff");
    expect(v([f({ endLine: 4 })]).items[0].endLine).toBe(4);
  });
  it("merges duplicates and sorts", () => {
    expect(v([f(), f()]).items).toHaveLength(1);
    const r = v([f({ severity: "nit", title: "n" }), f({ severity: "blocker", title: "b" }), f({ severity: "major", title: "m" })]);
    expect(r.items.map((i) => i.severity)).toEqual(["blocker", "major", "nit"]);
  });
  it("accepts renamed old path and checks side", () => {
    expect(v([f({ path: "old.ts", line: 2, evidence: "here" })]).items).toHaveLength(1);
    expect(v([f({ line: 2, side: "old", evidence: "const b = 2;" })]).items).toHaveLength(1);
    expect(v([f({ line: 2, side: "new", evidence: "const b = 2;" })]).dropped[0].reason).toBe("evidence not found");
  });
  it("old-side line number cited as new is not in diff", () => {
    expect(v([f({ path: "dead.ts", line: 1, side: "old", evidence: "d1" })]).items).toHaveLength(1);
    expect(v([f({ path: "dead.ts", line: 1, side: "new", evidence: "d1" })]).dropped[0].reason).toBe("line not in diff");
  });
});

describe("extractFindings", () => {
  const sections = "## Verdict\nv\n\n## Points of contention\nc\n\n## Dissent\nNone.";
  const block = '```json\n{"findings": [{"path":"a"}]}\n```';
  it("separates block from prose", () => {
    const r = extractFindings(`${sections}\n\n${block}`);
    expect(r.prose).toBe(sections);
    expect(r.findings).toEqual([{ path: "a" }]);
    expect(r.parseError).toBeUndefined();
  });
  it("no block: prose unchanged, parseError", () => {
    const r = extractFindings(sections + "\n");
    expect(r.prose).toBe(sections + "\n");
    expect(r.parseError).toBe("no findings block");
  });
  it("empty findings", () => {
    const r = extractFindings('x\n```json\n{"findings": []}\n```');
    expect(r.findings).toEqual([]);
    expect(r.parseError).toBeUndefined();
  });
  it("malformed block is removed and flagged", () => {
    const r = extractFindings(`${sections}\n\n\`\`\`json\n{"findings": [oops\n\`\`\``);
    expect(r.prose).toBe(sections);
    expect(r.parseError).toMatch(/findings/);
    expect(r.findings).toBeUndefined();
  });
  it("unclosed fence runs to end", () => {
    const r = extractFindings(`${sections}\n\n\`\`\`json\n{"findings": [`);
    expect(r.prose).toBe(sections);
    expect(r.parseError).toBeDefined();
  });
  it("leaves earlier json fences without findings", () => {
    const quote = '```json\n{"a": 1}\n```';
    const r = extractFindings(`${quote}\n\n${sections}\n\n${block}`);
    expect(r.prose).toContain(quote);
    expect(r.prose).not.toContain("findings");
  });
});

describe("Codex review fixes", () => {
  const base = { side: "new", severity: "minor", title: "t", impact: "i" } as const;
  it("decodes git-quoted paths", () => {
    expect(unquoteGitPath('"caf\\303\\251.ts"')).toBe("café.ts");
    expect(unquoteGitPath('"a\\tb\\"c"')).toBe('a\tb"c');
    expect(unquoteGitPath("plain.ts")).toBe("plain.ts");
    const patch = [
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      '--- "a/caf\\303\\251.ts"', '+++ "b/caf\\303\\251.ts"',
      "@@ -1 +1 @@", "-old", "+new line",
    ].join("\n");
    const files = parseUnifiedDiff(patch);
    expect(files.map((f) => f.path)).toEqual(["café.ts"]);
    expect(validateFindings([{ ...base, path: "café.ts", line: 1, evidence: "new line" }], files).items).toHaveLength(1);
  });
  it("merges a type change's two sections and validates the new side", () => {
    const patch = [
      "diff --git a/l b/l", "deleted file mode 100644", "--- a/l", "+++ /dev/null", "@@ -1 +0,0 @@", "-text",
      "diff --git a/l b/l", "new file mode 120000", "--- /dev/null", "+++ b/l", "@@ -0,0 +1 @@", "+target",
    ].join("\n");
    const files = parseUnifiedDiff(patch);
    expect(files.map((f) => f.path)).toEqual(["l"]);
    const r = validateFindings([{ ...base, path: "l", line: 1, evidence: "target" }, { ...base, side: "old", path: "l", line: 1, evidence: "text" }], files);
    expect(r.items).toHaveLength(2);
  });
  it("keeps a quoted findings example in prose when there is no trailing block", () => {
    const raw = 'See:\n```json\n{"findings": [1]}\n```\nThen more prose.';
    expect(extractFindings(raw)).toEqual({ prose: raw, parseError: "no findings block" });
    const nonBlock = 'x\n```json\n{"other": {"findings": []}}\n```';
    expect(extractFindings(nonBlock).prose).toBe(nonBlock);
  });
});

describe("classifyFindingsResult", () => {
  const d = { finding: {}, reason: "bad shape" };
  it("classifies by parseError, items and drops", () => {
    expect(classifyFindingsResult(undefined)).toBe("unavailable");
    expect(classifyFindingsResult({ items: [], dropped: [], parseError: "no findings block" })).toBe("unavailable");
    expect(classifyFindingsResult({ items: [1], dropped: [d], parseError: "x" })).toBe("unavailable");
    expect(classifyFindingsResult({ items: [1], dropped: [d] })).toBe("partially_rejected");
    expect(classifyFindingsResult({ items: [], dropped: [d, d] })).toBe("all_rejected");
    expect(classifyFindingsResult({ items: [1], dropped: [] })).toBe("retained");
    expect(classifyFindingsResult({ items: [], dropped: [] })).toBe("empty");
  });
  it("a bad-shape candidate is all_rejected; coalesced duplicates are retained", () => {
    expect(classifyFindingsResult(validateFindings([{ path: "src/a.ts" }], files))).toBe("all_rejected");
    expect(classifyFindingsResult(v([f(), f()]))).toBe("retained");
  });
});

describe("findingsStatusSentence", () => {
  const d = { finding: {}, reason: "bad shape" };
  it("words each status", () => {
    expect(findingsStatusSentence({ items: [], dropped: [] })).toBe("No findings reported for the captured patch.");
    expect(findingsStatusSentence({ items: [], dropped: [d] })).toBe("No grounded findings were retained. Validation rejected 1 proposed finding.");
    expect(findingsStatusSentence({ items: [1], dropped: [d, d] })).toBe("Validation rejected 2 proposed findings.");
    expect(findingsStatusSentence({ items: [1], dropped: [] })).toBeUndefined();
    expect(findingsStatusSentence({ items: [], dropped: [], parseError: "no findings block" })).toBe("Findings unavailable (no findings block).");
    expect(findingsStatusSentence(undefined)).toBe("Findings unavailable.");
  });
});

describe("parseUnifiedDiff metadata", () => {
  const P = (...l: string[]) => parseUnifiedDiff([...l, ""].join("\n"));
  it("keeps hunk numbers, counts, copy and /dev/null flags", () => {
    const [a] = P("diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -10,4 +12,5 @@", " a", " b", " c", " d", "+e");
    expect(a.hunks[0]).toMatchObject({ oldStart: 10, oldCount: 4, newStart: 12, newCount: 5 });
    const [b] = P("diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -3 +3 @@", "-a", "+b");
    expect(b.hunks[0]).toMatchObject({ oldStart: 3, oldCount: 1, newStart: 3, newCount: 1 });
    const [c] = P("diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -3,0 +4,2 @@", "+p", "+q");
    expect(c.hunks[0]).toMatchObject({ oldStart: 3, oldCount: 0 });
    expect(c.hunks[0].lines).toEqual([{ new: 4, text: "p" }, { new: 5, text: "q" }]);
    const [r] = P("diff --git a/a.ts b/b.ts", "rename from a.ts", "rename to b.ts", "--- a/a.ts", "+++ b/b.ts", "@@ -1 +1 @@", "-x", "+y");
    expect(r).toMatchObject({ path: "b.ts", oldPath: "a.ts" });
    expect(r.copy).toBeUndefined();
    const [cp] = P("diff --git a/a.ts b/c.ts", "copy from a.ts", "copy to c.ts", "--- a/a.ts", "+++ b/c.ts", "@@ -1 +1 @@", "-x", "+y");
    expect(cp).toMatchObject({ path: "c.ts", oldPath: "a.ts", copy: true });
    const [n] = P("diff --git a/n.ts b/n.ts", "new file mode 100644", "--- /dev/null", "+++ b/n.ts", "@@ -0,0 +1,2 @@", "+a", "+b");
    expect(n.fromDevNull).toBe(true);
    expect(n.hunks[0]).toMatchObject({ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 });
    const [d] = P("diff --git a/d.ts b/d.ts", "deleted file mode 100644", "--- a/d.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-a");
    expect(d).toMatchObject({ path: "d.ts", toDevNull: true });
    expect(d.oldPath).toBeUndefined();
  });
});
