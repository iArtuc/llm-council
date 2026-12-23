import { describe, expect, it } from "vitest";
import {
  buildRunRecord, coverageFromPatch, coverageOf, isCompletePatch, patchFiles, patchSliceOf,
  type ArtifactSource, type GitDiffSource, type RunRecord, type Transcript,
} from "../src/index.js";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts", "index 111..222 100644", "--- a/src/a.ts", "+++ b/src/a.ts",
  "@@ -1,2 +1,3 @@", " keep", "+risky()", " end",
  "diff --git a/b.txt b/b.txt", "--- a/b.txt", "+++ b/b.txt", "@@ -1 +1 @@", "-x", "+y", "",
].join("\n");

const sec = (name: string, extra: string[] = []) => [`diff --git a/${name} b/${name}`, ...extra];

describe("patch coverage", () => {
  describe("isCompletePatch", () => {
    it("accepts a whole patch and rejects damaged ones", () => {
      expect(isCompletePatch(PATCH)).toBe(true);
      expect(isCompletePatch("")).toBe(false);
      expect(isCompletePatch("x\n" + PATCH)).toBe(false);
      expect(isCompletePatch(PATCH.slice(0, PATCH.indexOf("+risky()") + 3))).toBe(false);
      expect(isCompletePatch(PATCH + "garbage\n")).toBe(false);
    });
    it("rejects a patch cut right after a section header", () => {
      expect(isCompletePatch(PATCH + "diff --git a/c b/c\n")).toBe(false);
      expect(isCompletePatch(PATCH + "diff --git a/c b/c\nindex 1..2 100644\n")).toBe(false);
      expect(isCompletePatch(PATCH + "diff --git a/c b/c\nnew file mode 100644\n--- /dev/null\n+++ b/c\n")).toBe(false);
      expect(isCompletePatch("diff --git a/c b/c\n" + PATCH)).toBe(false);
      expect(isCompletePatch(PATCH + "diff --git a/e b/e\nnew file mode 100644\nindex 0000000..e69de29\n")).toBe(true);
    });
    it("counts an empty line inside a hunk as context", () => {
      const p = ["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1,2 +1,2 @@", "", "-x", "+y", ""].join("\n");
      expect(isCompletePatch(p)).toBe(true);
    });
    it("accepts metadata-only, binary and no-newline sections", () => {
      const p = [
        ...sec("r.ts", ["similarity index 100%", "rename from o.ts", "rename to r.ts"]),
        ...sec("m.sh", ["old mode 100644", "new mode 100755"]),
        ...sec("i.png", ["index 1..2 100644", "Binary files a/i.png and b/i.png differ"]),
        ...sec("j.bin", ["index 1..2", "GIT binary patch", "literal 3", "Gc$@F", ""]),
        ...sec("n.txt", ["--- a/n.txt", "+++ b/n.txt", "@@ -1 +1 @@", "-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file"]),
        "",
      ].join("\n");
      expect(isCompletePatch(p)).toBe(true);
    });
  });

  describe("patchFiles", () => {
    it("decodes an unquoted name containing ' b/' for binary and mode-only sections", () => {
      const bin = "diff --git a/demo b/data.bin b/demo b/data.bin\nindex 1..2 100644\nBinary files a/demo b/data.bin and b/demo b/data.bin differ\n";
      const mode = "diff --git a/x b/y.sh b/x b/y.sh\nold mode 100644\nnew mode 100755\n";
      expect(patchFiles(bin + mode)).toMatchObject([{ path: "demo b/data.bin", binary: true }, { path: "x b/y.sh", nonBinary: true }]);
      expect(patchFiles(bin)[0].oldPath).toBeUndefined();
    });
    it("decodes a header with one quoted side", () => {
      expect(patchFiles('diff --git a/p q "b/p\\tq"\nold mode 100644\nnew mode 100755\n')).toMatchObject([{ path: "p\tq", oldPath: "p q" }]);
    });
    it("treats an unmerged-path notice as a notice, not a file", () => {
      const p = "* Unmerged path c.txt\n" + PATCH.replace("diff --git a/b.txt", "* Unmerged path d.txt\ndiff --git a/b.txt");
      expect(isCompletePatch(p)).toBe(true);
      expect(patchFiles(p).map((f) => f.path)).toEqual(["src/a.ts", "b.txt"]);
      expect(coverageFromPatch(p).files.map((f) => f.path)).toEqual(["src/a.ts", "b.txt"]);
    });
    it("splits sections only at LF", () => {
      for (const sep of ["\r", "\u2028", "\u2029"]) {
        const p = PATCH.replace("+risky()", `+risky()${sep}diff --git a/ghost b/ghost`).replace(" keep", ` keep${sep}Binary files a/k and b/k differ`);
        expect(isCompletePatch(p)).toBe(true);
        expect(patchFiles(p)).toMatchObject([{ path: "src/a.ts", binary: false, nonBinary: true, chars: p.indexOf("diff --git a/b.txt") }, { path: "b.txt" }]);
      }
    });
    it("merges a type change into one entry whose chars add up", () => {
      const a = [...sec("a.txt", ["deleted file mode 100644", "--- a/a.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-x"])].join("\n") + "\n";
      const b = [...sec("a.txt", ["new file mode 120000", "--- /dev/null", "+++ b/a.txt", "@@ -0,0 +1 @@", "+target"])].join("\n") + "\n";
      const files = patchFiles(a + b);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ path: "a.txt", adds: 1, dels: 1, binary: false, nonBinary: true, chars: a.length + b.length });
    });
    it("decodes a quoted binary path", () => {
      const p = `diff --git "a/bin \\"q\\".dat" "b/bin \\"q\\".dat"\nindex 1..2 100644\nBinary files "a/bin \\"q\\".dat" and "b/bin \\"q\\".dat" differ\n`;
      expect(patchFiles(p)).toMatchObject([{ path: 'bin "q".dat', binary: true, nonBinary: false }]);
    });
  });

  describe("coverageFromPatch", () => {
    const rename = [...sec("old.ts"), ""].join("\n").replace("a/old.ts b/old.ts", "a/old.ts b/new.ts") + "similarity index 100%\nrename from old.ts\nrename to new.ts\n";
    const item = (path: string) => ({ path, line: 1, side: "old" as const, severity: "minor" as const, title: "t", evidence: "e", impact: "i" });
    it("attributes an old-side finding to the renamed row", () => {
      const c = coverageFromPatch(rename, { items: [item("old.ts")], dropped: [] });
      expect(c.files).toEqual([{ path: "new.ts", oldPaths: ["old.ts"], findings: 1, dropped: 0 }]);
    });
    it("gives a mode-only change a row", () => {
      const p = sec("m.sh", ["old mode 100644", "new mode 100755"]).join("\n") + "\n";
      expect(coverageFromPatch(p, { items: [], dropped: [] }).files).toMatchObject([{ path: "m.sh", findings: 0 }]);
    });
    it("splits binary and text paths", () => {
      const p = sec("i.png", ["Binary files a/i.png and b/i.png differ"]).join("\n") + "\n"
        + sec("t.txt", ["Binary files a/t.txt and b/t.txt differ"]).join("\n") + "\n"
        + sec("t.txt", ["--- a/t.txt", "+++ b/t.txt", "@@ -1 +1 @@", "-a", "+b"]).join("\n") + "\n";
      const c = coverageFromPatch(p, { items: [], dropped: [] });
      expect(c.files.map((f) => f.path)).toEqual(["t.txt"]);
      expect(c.binary).toEqual(["i.png", "t.txt"]);
    });
    it("counts findings as null, null and 0", () => {
      expect(coverageFromPatch(PATCH).files.map((f) => f.findings)).toEqual([null, null]);
      expect(coverageFromPatch(PATCH, { items: [], dropped: [], parseError: "x" }).files.map((f) => f.findings)).toEqual([null, null]);
      expect(coverageFromPatch(PATCH, { items: [], dropped: [] }).files.map((f) => f.findings)).toEqual([0, 0]);
    });
    it("counts grounded drops per file", () => {
      const c = coverageFromPatch(PATCH, { items: [], dropped: [{ finding: { path: "b.txt" }, reason: "line not in diff" }, { finding: { path: "b.txt" }, reason: "bad shape" }] });
      expect(c.files.map((f) => f.dropped)).toEqual([0, 1]);
    });
  });

  describe("patchSliceOf", () => {
    const T = { runId: "r", question: "", answers: {}, leaderboard: [], errors: [], verdict: null } as unknown as Transcript;
    const src = (extra: Partial<GitDiffSource> = {}): ArtifactSource => ({
      kind: "git-diff", selector: "worktree", baseSha: "a".repeat(40), headSha: "b".repeat(40), paths: [], omitted: { untracked: [], binary: [] }, ...extra,
    });
    const rec = (artifact: string | undefined, source: ArtifactSource | undefined, mode: "review" | "ask" = "review", t: Partial<Transcript> = {}): RunRecord =>
      buildRunRecord({ ...T, ...t }, { timestamp: "t", mode, effort: "low", members: ["claude"], ...(artifact !== undefined ? { artifact } : {}), ...(source ? { artifactSource: source } : {}) });
    const header = (n: string, extra = "") => `Git diff (worktree, aaaaaaa..bbbbbbb, ${n} files, +1/-1)${extra}\n\n`;
    const untr = (names: string[], capped: boolean) =>
      capped && names.length > 20 ? `${names.slice(0, 20).join(", ")}, and ${names.length - 20} more` : names.join(", ");
    const wrapped = (names: string[], capped: boolean) => `${header("2", `\nOmitted: untracked ${untr(names, capped)}`)}${PATCH}`;

    it("returns a valid range as via range", () => {
      const art = `HEAD\n\n${PATCH}\n=== ctx ===\nx`;
      const s = patchSliceOf(rec(art, src({ patchRange: { start: 6, end: 6 + PATCH.length } })));
      expect(s).toEqual({ status: "known", patch: PATCH, via: "range" });
    });
    it("treats a bad range as unknown even when the prefix would recover", () => {
      const art = PATCH;
      const bad = [{ start: -1, end: 5 }, { start: 0, end: art.length + 1 }, { start: 5, end: 5 }, { start: 0.5, end: 9 }, { start: 0, end: 9.5 }, { start: 2, end: art.length }];
      for (const patchRange of bad) expect(patchSliceOf(rec(art, src({ patchRange })))).toEqual({ status: "unknown" });
    });
    it("treats an explicit null range as unknown, never legacy", () => {
      expect(patchSliceOf(rec(PATCH, src({ patchRange: null as unknown as { start: number; end: number } })))).toEqual({ status: "unknown" });
    });
    it("is null without a git-diff source", () => {
      expect(patchSliceOf(rec(PATCH, undefined))).toBeNull();
    });
    it("recovers a bare patch as legacy", () => {
      expect(patchSliceOf(rec(PATCH, src()))).toEqual({ status: "known", patch: PATCH, via: "legacy" });
    });
    it("recovers a wrapped artifact, in either list format", () => {
      const three = ["x", "y", "z"];
      expect(patchSliceOf(rec(wrapped(three, false), src({ omitted: { untracked: three, binary: [] } })))).toMatchObject({ status: "known", patch: PATCH });
      const many = Array.from({ length: 25 }, (_, i) => `n${i + 1}`);
      for (const capped of [false, true]) {
        expect(patchSliceOf(rec(wrapped(many, capped), src({ omitted: { untracked: many, binary: [] } })))).toMatchObject({ status: "known", patch: PATCH, via: "legacy" });
      }
    });
    it("recovers Paths, base label and binary names", () => {
      const art = `Git diff (base main, aaaaaaa..bbbbbbb, 2 files, +1/-1)\nPaths: a, b\nOmitted: untracked u; binary i.png, j.png\n\n${PATCH}`;
      const s = src({ selector: "base", base: "main", paths: ["a", "b"], omitted: { untracked: ["u"], binary: ["i.png", "j.png"] } });
      expect(patchSliceOf(rec(art, s))).toMatchObject({ status: "known", patch: PATCH });
    });
    it("takes the real patch after an untracked name that spells a header", () => {
      const names = ["n\n\ndiff --git a/fake b/fake\n"];
      const s = patchSliceOf(rec(wrapped(names, false), src({ omitted: { untracked: names, binary: [] } })));
      expect(s).toEqual({ status: "known", patch: PATCH, via: "legacy" });
    });
    it("is unknown without an artifact, with context files and no range, on a wrong prefix or a malformed patch", () => {
      expect(patchSliceOf(rec(undefined, src()))).toEqual({ status: "unknown" });
      expect(patchSliceOf(rec(PATCH, src({ contextFiles: [{ path: "c", bytes: 1, chars: 1 }] })))).toEqual({ status: "unknown" });
      expect(patchSliceOf(rec(wrapped(["x"], false), src({ headSha: "c".repeat(40), omitted: { untracked: ["x"], binary: [] } })))).toEqual({ status: "unknown" });
      expect(patchSliceOf(rec(wrapped(["x"], false) + "garbage\n", src({ omitted: { untracked: ["x"], binary: [] } })))).toEqual({ status: "unknown" });
    });
    it("is unknown when the two list formats disagree", () => {
      const names = Array.from({ length: 25 }, (_, i) => `n${i + 1}`);
      names[20] = "and 5 more\n\ndiff --git a/z b/z\n--- a/z\n+++ b/z\n@@ -1 +1,2 @@\n+c";
      const art = wrapped(names, false);
      expect(patchSliceOf(rec(art, src({ omitted: { untracked: names, binary: [] } })))).toEqual({ status: "unknown" });
    });

    it("coverageOf is null for ask and files sources, known or unknown otherwise", () => {
      expect(coverageOf(rec(PATCH, src(), "ask"))).toBeNull();
      expect(coverageOf(rec(PATCH, { kind: "files", files: [] }))).toBeNull();
      const known = coverageOf(rec(PATCH, src({ omitted: { untracked: ["u"], binary: [] } }), "review", { findings: { items: [], dropped: [] } }));
      expect(known).toMatchObject({ status: "known", untracked: ["u"], binary: [] });
      expect(known && known.status === "known" && known.files.map((f) => f.path)).toEqual(["src/a.ts", "b.txt"]);
      expect(coverageOf(rec(undefined, src({ omitted: { untracked: ["u"], binary: ["z"] } })))).toEqual({ status: "unknown", untracked: ["u"], recordedBinary: ["z"] });
    });
  });
});
