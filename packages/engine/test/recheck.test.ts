import { describe, it, expect } from "vitest";
import { buildRunRecord } from "../src/run-record.js";
import { parseUnifiedDiff } from "../src/findings.js";
import { buildRecheckEvidence, findingTargets, PathState, RECHECK_EVIDENCE_CAP, recheckPrompt, selectFindings, validateRecheckReply } from "../src/recheck.js";
import type { Finding } from "../src/types.js";

const PARENT_PATCH = [
  "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,4 @@", " keep", "+risky()", "+risky2()", " end",
  "diff --git a/old.ts b/new.ts", "similarity index 80%", "rename from old.ts", "rename to new.ts", "--- a/old.ts", "+++ b/new.ts", "@@ -1,2 +1,2 @@", "-gone()", "+here()", " tail", "",
].join("\n");
const F = (o: Partial<Finding>): Finding => ({ path: "a.ts", line: 2, side: "new", severity: "major", title: "T", evidence: "risky()", impact: "bad", ...o });
const parentOf = (patch: string, items: Finding[]) =>
  buildRunRecord(
    { runId: "P", question: "q", answers: {}, states: {}, leaderboard: [], debateRounds: [], chairmanId: null, verdict: "v", errors: [], findings: { items, dropped: [] } },
    { timestamp: "t", mode: "review", effort: "low", members: ["claude"], artifact: patch },
  );
const parent = (items: Finding[]) => parentOf(PARENT_PATCH, items);
const CUR = parseUnifiedDiff([
  "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,3 @@", " keep", "+safe()", " end",
  "diff --git a/old.ts b/new.ts", "rename from old.ts", "rename to new.ts", "--- a/old.ts", "+++ b/new.ts", "@@ -1,2 +1,2 @@", "-gone()", "+here()", " tail", "",
].join("\n"));
const ok = (...paths: string[]) => ({ files: CUR, states: Object.fromEntries(paths.map((p) => [p, "ok" as PathState])) });
const count = (s: string, sub: string) => s.split(sub).length - 1;

describe("recheck", () => {
  it("selectFindings", () => {
    expect(selectFindings("1,3", 3)).toEqual([1, 3]);
    expect(selectFindings("3,1,3", 3)).toEqual([1, 3]);
    expect(selectFindings("all", 2)).toEqual([1, 2]);
    const e = selectFindings("4", 3) as { error: string };
    expect(e.error).toContain("4");
    expect(e.error).toContain("3");
  });

  describe("evidence", () => {
    it("sends a shared hunk and a shared current patch once", () => {
      const ev = buildRecheckEvidence(parent([F({}), F({ line: 3, evidence: "risky2()", title: "U" })]), [1, 2], ok("a.ts"));
      expect(count(ev.text, "### H1 (a.ts)")).toBe(1);
      expect(ev.text).not.toContain("H2");
      expect(count(ev.text, "### C1 (a.ts)")).toBe(1);
      expect(ev.text).toContain("Finding #1");
      expect(ev.text).toContain("Finding #2");
      expect(ev.pending.map((p) => p.id)).toEqual([1, 2]);
      expect(ev.chars).toBe(ev.text.length);
    });
    it("locates a finding on the old side by its old line number", () => {
      const ev = buildRecheckEvidence(parent([F({ path: "old.ts", side: "old", line: 1, evidence: "gone()" })]), [1], ok("new.ts"));
      expect(ev.pending).toMatchObject([{ id: 1, path: "new.ts", title: "T" }]);
      expect(ev.text).toContain("-1| gone()");
    });
    it("a parent rename uses only the destination's current section", () => {
      const ev = buildRecheckEvidence(parent([F({ path: "new.ts", line: 1, evidence: "here()" })]), [1], ok("new.ts"));
      expect(ev.text).toContain("### C1 (new.ts)");
      expect(ev.text).not.toContain("safe()");
    });
    it.each([
      ["reverted", "change reverted; nothing left to check"],
      ["removed", "path removed or moved"],
      ["binary", "binary change; cannot check"],
      ["untracked", "path is untracked; git cannot diff it"],
      ["non-regular", "not a regular file"],
      ["empty", "no textual change to check"],
      ["ignored", "path is now ignored by git; it is no longer an untracked addition"],
      ["unsafe", "path is a symlink, in a nested repository or not a regular file; cannot check"],
    ] as const)("a %s path is settled as cant_tell", (state, reason) => {
      const ev = buildRecheckEvidence(parent([F({})]), [1], { files: CUR, states: { "a.ts": state } });
      expect(ev.settled).toEqual([{ id: 1, path: "a.ts", title: "T", status: "cant_tell", reason, reasonCode: state }]);
      expect(ev.pending).toEqual([]);
      expect(ev.text).toBe("");
    });
  });

  describe("reply", () => {
    const pending = buildRecheckEvidence(parent([F({}), F({ path: "new.ts", line: 1, evidence: "here()" })]), [1, 2], ok("a.ts", "new.ts")).pending;
    const reply = (results: unknown) => JSON.stringify({ results });
    const rows = (raw: string, p = pending) => {
      const r = validateRecheckReply(raw, p);
      if ("error" in r) throw new Error(r.error);
      return r.rows;
    };
    it("keeps a resolved row citing a + line and a still_present row citing a context line", () => {
      const r = rows(reply([{ id: 1, status: "resolved", reason: "fixed", line: 2, quote: "safe()" }, { id: 2, status: "still_present", reason: "same", line: 2, quote: "tail" }]));
      expect(r[0]).toMatchObject({ status: "resolved", cite: { path: "a.ts", line: 2, text: "safe()" } });
      expect(r[1]).toMatchObject({ status: "still_present", cite: { path: "new.ts", line: 2, text: "tail" } });
    });
    it("downgrades a citation of an old-side line, another path's line, or no line", () => {
      // a.ts current patch has new lines 1..3 only; new.ts has 1..2: line 3 is not new.ts's.
      const r = rows(reply([{ id: 1, status: "resolved", reason: "x" }, { id: 2, status: "resolved", reason: "x", line: 3 }]));
      expect(r.map((x) => x.status)).toEqual(["cant_tell", "cant_tell"]);
      expect(rows(reply([{ id: 1, status: "resolved", reason: "x", line: 99 }, { id: 2, status: "cant_tell", reason: "?" }])).map((x) => x.status)).toEqual(["cant_tell", "cant_tell"]);
    });
    it("downgrades a cited number whose quote is another line (old-side collision) or missing", () => {
      // a.ts current: new line 2 is `safe()`; a removed line's old number 2 would collide with it.
      const r = rows(reply([{ id: 1, status: "resolved", reason: "x", line: 2, quote: "risky()" }, { id: 2, status: "resolved", reason: "x", line: 2 }]));
      expect(r.map((x) => x.status)).toEqual(["cant_tell", "cant_tell"]);
      expect(r[0].reason).toContain("quote does not match");
    });
    it("a missing row and a bad status become cant_tell", () => {
      const r = rows(reply([{ id: 2, status: "fixed", reason: "x", line: 1 }]));
      expect(r[0].reason).toBe("no row in the reply");
      expect(r[1].status).toBe("cant_tell");
    });
    it("fails the reply on bad JSON, a bad envelope, a duplicate or an unexpected id", () => {
      for (const raw of ["not json", '{"results":{}}', reply([{ id: 1, status: "cant_tell", reason: "" }, { id: 1, status: "cant_tell", reason: "" }]), reply([{ id: 9, status: "cant_tell", reason: "" }])]) {
        expect(validateRecheckReply(raw, pending), raw).toHaveProperty("error");
      }
    });
    it("compares the quote with the line's own whitespace: an indentation-only change does not match the removed line", () => {
      const patch = (...l: string[]) => ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", ...l, ""].join("\n");
      const one = (cur: string[], line: number, quote: string) => {
        const par = parentOf(patch("@@ -1 +1 @@", "-  risky()", "+    risky()"), [F({ line: 1 })]);
        const pend = buildRecheckEvidence(par, [1], { files: parseUnifiedDiff(patch(...cur)), states: { "a.ts": "ok" } }).pending;
        const r = validateRecheckReply(reply([{ id: 1, status: "resolved", reason: "ok", line, quote }]), pend);
        if ("error" in r) throw new Error(r.error);
        return r.rows[0];
      };
      const cur = ["@@ -1 +1 @@", "-  risky()", "+    risky()"];
      expect(one(cur, 1, "  risky()").status).toBe("cant_tell"); // the removed line's text
      expect(one(cur, 1, "    risky()").status).toBe("resolved");
      expect(one(cur, 1, "     risky()").status).toBe("resolved"); // with the `| ` separator
      expect(one(cur, 1, "+1|     risky()\r\n").status).toBe("resolved"); // the whole evidence line
      expect(one(cur, 1, "   risky()")).toMatchObject({ status: "cant_tell", reasonCode: "reply_quote_mismatch" }); // leading whitespace differs
      // ` x` removed, `  x` added: "  x" reads as either line, so it settles nothing.
      const amb = patch("@@ -1 +1 @@", "- x", "+  x");
      const par = parentOf(amb, [F({ line: 1 })]);
      const pend = buildRecheckEvidence(par, [1], { files: parseUnifiedDiff(amb), states: { "a.ts": "ok" } }).pending;
      expect(validateRecheckReply(reply([{ id: 1, status: "resolved", reason: "ok", line: 1, quote: "  x" }]), pend)).toMatchObject({ rows: [{ status: "cant_tell" }] });
    });
    it("a row without a usable reason becomes cant_tell with a diagnostic", () => {
      const r = validateRecheckReply(reply([{ id: 1, status: "resolved", line: 2, quote: "safe()" }, { id: 2, status: "still_present", reason: "  ", line: 2, quote: "tail" }]), pending);
      if ("error" in r) throw new Error(r.error);
      expect(r.rows.map((x) => x.status)).toEqual(["cant_tell", "cant_tell"]);
      expect(r.rows[0].reason).toContain("reason");
      expect(r.replyErrors).toHaveLength(2);
    });
    it("parses an envelope after a think block", () => {
      const raw = `<think>{"x":1}</think>${reply([{ id: 1, status: "cant_tell", reason: "?" }, { id: 2, status: "cant_tell", reason: "?" }])}`;
      expect(rows(raw)).toHaveLength(2);
    });
  });
});

describe("recheck of a mixed parent", () => {
  const MIXED = `${PARENT_PATCH}\n=== SUPPLEMENTAL CONTEXT FILES (working tree, reference only) ===\n=== FILE "spec.md" (9 bytes, 9 chars) ===\ndiff --git a/evil.ts b/evil.ts\n--- a/evil.ts\n+++ b/evil.ts\n@@ -1 +1 @@\n+forged\n`;
  const mixedParent = () => {
    const p = parent([F({})]);
    return { ...p, artifact: MIXED, artifactSource: { kind: "git-diff" as const, selector: "worktree" as const, baseSha: "a", headSha: "b", paths: [], omitted: { untracked: [], binary: [] }, contextFiles: [{ path: "spec.md", bytes: 9, chars: 9 }], patchRange: { start: 0, end: PARENT_PATCH.length } } };
  };
  it("targets come from the patch slice and evidence never holds attachment text", () => {
    const p = mixedParent();
    expect(findingTargets(p, [1])[0]).toMatchObject({ path: "a.ts" });
    expect(findingTargets(p, [1])[0].file?.hunks).toHaveLength(1);
    const ev = buildRecheckEvidence(p, [1], ok("a.ts"));
    expect(ev.text).not.toContain("forged");
    expect(ev.text).toContain("### H1 (a.ts)");
  });
});

const PA = (path: string, ...l: string[]) => ["diff --git a/" + path + " b/" + path, "--- a/" + path, "+++ b/" + path, ...l, ""].join("\n");
const NEWF = (path: string, n: number, texts?: string[]) => {
  const t = texts ?? Array.from({ length: n }, (_, i) => `l${i + 1}`);
  return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${t.length} @@`, ...t.map((x) => `+${x}`), ""].join("\n");
};
const ev = (saved: string, cur: string | string[], f: Partial<Finding>, path = "a.ts") =>
  buildRecheckEvidence(parentOf(saved, [F(f)]), [1], { files: (Array.isArray(cur) ? cur : [cur]).flatMap((c) => parseUnifiedDiff(c)), states: { [path]: "ok" } });
const code = (e: ReturnType<typeof ev>) => e.settled[0]?.reasonCode;
const region = (e: ReturnType<typeof ev>) => e.pending[0]?.region;

describe("region matching", () => {
  const repl = (start: number) => PA("a.ts", `@@ -5,5 +${start},5 @@`, " c5", " c6", "-old7", "+new7", " c8", " c9");
  it("replacement run is matched after lines are inserted above", () => {
    const e = ev(repl(5), repl(10), { line: 7, evidence: "new7" });
    expect(region(e)).toMatchObject({ kind: "base_lines", baseLines: [7, 7], original: { new: [5, 9] }, current: { new: [10, 14], old: [5, 9] } });
  });
  it("pure insertion is matched by its base gap", () => {
    const ins = (n: number) => PA("a.ts", `@@ -3,3 +${n},4 @@`, " c3", " c4", "+ins", " c5");
    expect(region(ev(ins(3), ins(8), { line: 5, evidence: "ins" }))).toMatchObject({ kind: "base_gap", gapAfter: 4, current: { new: [8, 11] } });
  });
  it("two edits in one hunk: the undone one gets its original lines, the other its match", () => {
    const both = PA("a.ts", "@@ -1,9 +1,11 @@", " a1", " a2", "+x", " a3", " a4", " a5", " a6", "+y", " a7", " a8", " a9");
    const onlyY = PA("a.ts", "@@ -3,7 +3,8 @@", " a3", " a4", " a5", " a6", "+y", " a7", " a8", " a9");
    expect(region(ev(both, onlyY, { line: 3, evidence: "x" }))).toMatchObject({ undone: true, gapAfter: 2, current: { new: [1, 5] } });
    expect(region(ev(both, onlyY, { line: 8, evidence: "y" }))).toMatchObject({ kind: "base_gap", gapAfter: 6 });
  });
  it("the same removed text at another base location is not a match", () => {
    const at = (n: number) => PA("a.ts", `@@ -${n},3 +${n},3 @@`, " k1", "-old", "+new", " k2");
    expect(code(ev(at(4), at(8), { line: 5, evidence: "new" }))).toBe("current_region_unmatched");
  });
  describe("an undone change", () => {
    const away = (...l: string[]) => PA("a.ts", "@@ -40,2 +40,3 @@", " c40", ...l, " c41");
    const above = PA("a.ts", "@@ -1,2 +1,4 @@", " c1", "+n1", "+n2", " c2");
    const f = { line: 7, evidence: "new7" };
    const reverted = (o: Partial<Finding>) => buildRecheckEvidence(parentOf(repl(5), [F(o)]), [1], { files: [], states: { "a.ts": "reverted" } });
    it("sends the restored code to the model, for new-side and old-side findings", () => {
      for (const e of [reverted(f), reverted({ side: "old", line: 7, evidence: "old7" }), ev(repl(5), away("+x"), f)]) {
        expect(e.settled).toEqual([]);
        expect(region(e)).toMatchObject({ undone: true, baseLines: [7, 7], current: { new: [5, 9] } });
        expect(e.text).toContain(" 7| old7");
        expect(e.text).toContain("the reviewed edit was undone: C1 is the original code");
      }
      expect(ev(repl(5), away("+x"), f).text).toContain("(context, not citable)\n+41| x");
    });
    it("numbers the restored lines as they are now, and a citation of them is accepted", () => {
      const e = ev(repl(5), above, f);
      expect(e.text).toContain(" 9| old7");
      const r = validateRecheckReply(JSON.stringify({ results: [{ id: 1, status: "resolved", reason: "ok", line: 9, quote: "old7" }] }), e.pending);
      expect(r).toMatchObject({ rows: [{ status: "resolved", cite: { path: "a.ts", line: 9, text: "old7" } }], replyErrors: [] });
    });
    it.each([
      ["the reviewed line was only moved", away("+  new7")],
      ["the line above was edited", PA("a.ts", "@@ -5,3 +5,3 @@", " c5", "-c6", "+C6", " old7")],
      ["a line was inserted below it", PA("a.ts", "@@ -7,2 +7,3 @@", " old7", "+in", " c8")],
      ["the file's other edits are large", away("+" + "x".repeat(4001))],
    ])("stays cant_tell when %s", (_n, cur) => {
      expect(code(ev(repl(5), cur, f))).toBe("current_region_unmatched");
    });
    it("stays cant_tell for a finding on an unchanged line", () => {
      expect(reverted({ line: 6, evidence: "c6" }).settled[0]).toMatchObject({ status: "cant_tell", reasonCode: "reverted" });
    });
  });
  it("two current runs with the same footprint are ambiguous", () => {
    const one = repl(5);
    expect(code(ev(one, [one, one], { line: 7, evidence: "new7" }))).toBe("current_region_ambiguous");
  });
  it("original region selection", () => {
    const two = PA("a.ts", "@@ -1,6 +1,8 @@", " a1", "+x", " a2", " a3", "+y", " a4");
    expect(code(ev(two, two, { line: 3, evidence: "a2" }))).toBe("original_region_ambiguous"); // context both slices hold
    expect(code(ev(two, two, { line: 2, endLine: 5, evidence: "x" }))).toBe("original_region_ambiguous");
    expect(code(ev(two, two, { line: 99, evidence: "x" }))).toBe("original_hunk_missing");
    const copy = ["diff --git a/o.ts b/a.ts", "copy from o.ts", "copy to a.ts", "--- a/o.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-p", "+q", ""].join("\n");
    expect(code(ev(copy, copy, { line: 1, evidence: "q" }))).toBe("original_region_missing");
  });
  it("an old-side finding matches a current deletion; only context is citable, and none means no citation", () => {
    const del = PA("a.ts", "@@ -1,4 +1,3 @@", " a1", "-gone", " a2", " a3");
    const e = ev(del, del, { side: "old", line: 2, evidence: "gone" });
    expect(region(e)).toMatchObject({ kind: "base_lines", baseLines: [2, 2] });
    expect(e.text).toContain("-2| gone");
    const bare = PA("a.ts", "@@ -1 +0,0 @@", "-gone");
    expect(code(ev(bare, bare, { side: "old", line: 1, evidence: "gone" }))).toBe("current_region_no_citation");
  });
  it("a shared old line that differs only in whitespace is not a match", () => {
    const saved = PA("a.ts", "@@ -1,3 +1,3 @@", " a1", "-x", "+y", " a2");
    const cur = PA("a.ts", "@@ -1,3 +1,3 @@", " a1", "-x", "+y", "  a2");
    expect(code(ev(saved, cur, { line: 2, evidence: "y" }))).toBe("current_region_unmatched");
  });
  it("a saved rename matches only the same source and destination", () => {
    const ren = (from: string) => ["diff --git a/" + from + " b/b.ts", "rename from " + from, "rename to b.ts", "--- a/" + from, "+++ b/b.ts", "@@ -1,2 +1,2 @@", "-gone()", "+here()", " tail", ""].join("\n");
    expect(region(ev(ren("a.ts"), ren("a.ts"), { path: "b.ts", line: 1, evidence: "here()" }, "b.ts"))?.basePath).toBe("a.ts");
    expect(code(ev(ren("a.ts"), PA("b.ts", "@@ -1,2 +1,2 @@", "-gone()", "+here()", " tail"), { path: "b.ts", line: 1, evidence: "here()" }, "b.ts"))).toBe("current_region_unmatched");
  });
  describe("additions", () => {
    const f = (o: Partial<Finding> = {}) => ({ path: "n.ts", line: 4, endLine: 5, evidence: "l4", ...o });
    const run = (cur: string, o?: Partial<Finding>) => ev(NEWF("n.ts", 8), cur, f(o), "n.ts");
    const texts = (...mid: string[]) => ["l1", "l2", "l3", "l4", ...mid, "l5", "l6", "l7", "l8"];
    it("unchanged addition: the range plus one line each side", () => {
      expect(region(run(NEWF("n.ts", 8)))).toMatchObject({ kind: "addition_content", current: { new: [3, 6] } });
    });
    it("changed addition: the anchored span", () => {
      expect(region(run(NEWF("n.ts", 0, texts("X", "Y"))))).toMatchObject({ current: { new: [3, 8] } });
    });
    it("blank anchor, repeated anchor and a span grown by 7 do not match", () => {
      const blankSaved = NEWF("n.ts", 0, ["l1", "l2", "", "l4", "l5", "l6", "l7", "l8"]);
      expect(code(ev(blankSaved, NEWF("n.ts", 0, ["l1", "l2", "", "l4", "X", "l5", "l6", "l7", "l8"]), f(), "n.ts"))).toBe("current_region_unmatched");
      expect(code(run(NEWF("n.ts", 0, ["l1", "l2", "l3", "l3", "l4", "X", "l5", "l6", "l7", "l8"])))).toBe("current_region_ambiguous");
      expect(code(run(NEWF("n.ts", 0, texts("1", "2", "3", "4", "5", "6", "7"))))).toBe("current_region_unmatched");
    });
    it("both anchors collapsing onto one current line is no region", () => {
      const saved = NEWF("n.ts", 0, ["p", "K", "t", "K", "q"]);
      expect(code(ev(saved, NEWF("n.ts", 0, ["p", "K", "q"]), { path: "n.ts", line: 3, evidence: "t" }, "n.ts"))).toBe("current_region_unmatched");
    });
    it("an anchor that was repeated in the saved file cannot place the finding, even if one copy is left", () => {
      const saved = NEWF("n.ts", 0, ["a", "}", "b", "c", "}", "bad", "d"]);
      const cur = NEWF("n.ts", 0, ["a", "}", "b", "d"]);
      expect(code(ev(saved, cur, { path: "n.ts", line: 6, evidence: "bad" }, "n.ts"))).toBe("original_region_ambiguous");
    });
    it("an anchor repeated across a 50,000-line addition is ambiguous, fast", () => {
      const saved = NEWF("n.ts", 0, ["a", "K", "t", "b"]);
      const cur = NEWF("n.ts", 0, [...Array.from({ length: 50_000 }, () => "K"), "b"]);
      const t0 = performance.now();
      expect(code(ev(saved, cur, { path: "n.ts", line: 3, evidence: "t" }, "n.ts"))).toBe("current_region_ambiguous");
      expect(performance.now() - t0).toBeLessThan(1500);
    }, 30_000);
    it("an old-side finding in an addition has no change region", () => {
      expect(code(run(NEWF("n.ts", 8), { side: "old" }))).toBe("original_hunk_missing");
    });
  });
  it("a 150,000-line current replacement reaches the evidence cap instead of throwing", () => {
    const big = PA("a.ts", "@@ -5,5 +5,150004 @@", " c5", " c6", "-old7", Array.from({ length: 150_000 }, () => "+n").join("\n"), " c8", " c9");
    const e = ev(repl(5), big, { line: 7, evidence: "new7" });
    expect(e.pending).toHaveLength(1);
    expect(e.overCap).toBe(true);
  }, 30_000);
  it("a hunk of 20,000 separate insertions matches in linear time", () => {
    const n = 20_000;
    const lines: string[] = [];
    for (let i = 1; i <= n; i++) lines.push(` c${i}`, `+i${i}`);
    const hunk = PA("a.ts", `@@ -1,${n} +1,${2 * n} @@`, ...lines);
    const ids = [1, 2, 3, 4, 5];
    const t0 = performance.now();
    const e = buildRecheckEvidence(parentOf(hunk, ids.map((k) => F({ line: 2 * (n - k + 1), evidence: `i${n - k + 1}` }))), ids, { files: parseUnifiedDiff(hunk), states: { "a.ts": "ok" } });
    expect(e.pending.map((p) => p.region)).toMatchObject(ids.map((k) => ({ kind: "base_gap", gapAfter: n - k + 1 })));
    expect(performance.now() - t0).toBeLessThan(1500);
  }, 60_000);
  it("a nearby run 2 lines below the slice is context, not citable", () => {
    const two = PA("a.ts", "@@ -1,9 +1,11 @@", " a1", " a2", "+x", " a3", " a4", " a5", " a6", " a7", "+y", " a8");
    const e = ev(two, two, { line: 3, evidence: "x" });
    expect(region(e)?.current.nearby).toHaveLength(1);
    expect(e.text).toContain("(context, not citable)");
    expect(e.pending[0].slice.some((l) => l.text === "y")).toBe(false);
    expect(e.text).toContain("y");
  });
});

describe("scoped evidence and reply", () => {
  it("two findings in one saved hunk and one current region share H1 and C1", () => {
    const e = buildRecheckEvidence(parent([F({}), F({ line: 3, evidence: "risky2()", title: "U" })]), [1, 2], ok("a.ts"));
    expect(count(e.text, "### H1 (a.ts)")).toBe(1);
    expect(count(e.text, "### C1 (a.ts)")).toBe(1);
    expect(count(e.text, "original region H1; current region C1")).toBe(2);
  });
  it("a large unrelated edit elsewhere in the file is not sent", () => {
    const cur = PA("a.ts", "@@ -1,2 +1,3 @@", " keep", "+safe()", " end", "@@ -400,1 +401,2 @@", " far", `+${"z".repeat(30000)}`);
    const e = buildRecheckEvidence(parent([F({})]), [1], { files: parseUnifiedDiff(cur), states: { "a.ts": "ok" } });
    expect(e.text).not.toContain("zzzz");
    expect(e.chars).toBeLessThan(RECHECK_EVIDENCE_CAP / 2);
  });
  it("24000 chars fit and 24001 do not", () => {
    const at = (pad: number) => buildRecheckEvidence(parent([F({ evidence: "e".repeat(pad) })]), [1], ok("a.ts"));
    const pad = RECHECK_EVIDENCE_CAP - at(0).chars;
    expect(at(pad)).toMatchObject({ chars: RECHECK_EVIDENCE_CAP, overCap: false });
    expect(at(pad + 1)).toMatchObject({ chars: RECHECK_EVIDENCE_CAP + 1, overCap: true });
  });
  it("nothing pending gives empty evidence", () => {
    const e = buildRecheckEvidence(parent([F({})]), [1], { files: CUR, states: { "a.ts": "reverted" } });
    expect(e).toMatchObject({ text: "", chars: 0 });
  });
  const two = () => {
    const patch = PA("a.ts", "@@ -1,7 +1,9 @@", " a1", "+x", " a2", " a3", " a4", " a5", " a6", "+y", " a7");
    const par = parentOf(patch, [F({ line: 2, evidence: "x" }), F({ line: 8, evidence: "y", title: "U" })]);
    return buildRecheckEvidence(par, [1, 2], { files: parseUnifiedDiff(patch), states: { "a.ts": "ok" } });
  };
  const reply = (results: unknown) => JSON.stringify({ results });
  it("a line quoted from another finding's region is downgraded for this one", () => {
    const e = two();
    expect(e.pending.map((p) => p.region.current.ref)).toEqual(["C1", "C2"]);
    const r = validateRecheckReply(reply([{ id: 1, status: "resolved", reason: "ok", line: 8, quote: "y" }, { id: 2, status: "still_present", reason: "ok", line: 2, quote: "x" }]), e.pending);
    if ("error" in r) throw new Error(r.error);
    expect(r.rows.map((x) => [x.status, x.reasonCode, x.cite])).toEqual([["cant_tell", "reply_citation_outside_region", undefined], ["cant_tell", "reply_citation_outside_region", undefined]]);
  });
  it("a correct shifted line resolves with the slice's text and the region", () => {
    const e = ev(PA("a.ts", "@@ -5,5 +5,5 @@", " c5", " c6", "-old7", "+new7", " c8", " c9"), PA("a.ts", "@@ -5,5 +10,5 @@", " c5", " c6", "-old7", "+new7", " c8", " c9"), { line: 7, evidence: "new7" });
    const r = validateRecheckReply(reply([{ id: 1, status: "resolved", reason: "ok", line: 12, quote: "new7" }]), e.pending);
    if ("error" in r) throw new Error(r.error);
    expect(r.rows[0]).toMatchObject({ status: "resolved", cite: { path: "a.ts", line: 12, text: "new7" }, region: { kind: "base_lines" } });
  });
  it("a reply row for a pre-settled id is an unexpected id", () => {
    const patch = PA("a.ts", "@@ -1,2 +1,3 @@", " keep", "+x", " end");
    const par = parentOf(patch, [F({ line: 2, evidence: "x" }), F({ path: "gone.ts", line: 1, evidence: "q" })]);
    const e = buildRecheckEvidence(par, [1, 2], { files: parseUnifiedDiff(patch), states: { "a.ts": "ok", "gone.ts": "removed" } });
    expect(validateRecheckReply(reply([{ id: 2, status: "cant_tell", reason: "?" }]), e.pending)).toMatchObject({ error: expect.stringContaining("unexpected result id") });
  });
  it("the prompt carries the citation instruction", () => {
    expect(recheckPrompt(two())).toContain("Cite a numbered new-side line (+N| or N|) from the current region Cn named for that finding. Put its line number in line and its text in quote.");
  });
});

describe("additions in different new files", () => {
  it("equal spans in two new files get distinct current regions", () => {
    const parent = parentOf(NEWF("one.ts", 5) + NEWF("two.ts", 5), [F({ path: "one.ts", line: 3, evidence: "l3" }), F({ path: "two.ts", line: 3, evidence: "l3" })]);
    const files = parseUnifiedDiff(NEWF("one.ts", 5) + NEWF("two.ts", 5));
    const e = buildRecheckEvidence(parent, [1, 2], { files, states: { "one.ts": "ok", "two.ts": "ok" } });
    expect(e.pending.map((p) => p.region.current.ref)).toEqual(["C1", "C2"]);
    expect(e.text).toContain("### C2 (two.ts)");
  });
});
