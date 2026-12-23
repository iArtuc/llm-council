import { describe, it, expect } from "vitest";
import type { Coverage, Finding, FindingsResult } from "@council/engine";
import { clipBytes, limitReviewResult, MAX_RESULT_BYTES, RECOVERY, type SaveStatus, type ToolResult } from "../src/review-result.js";

const size = (r: unknown) => Buffer.byteLength(JSON.stringify(r), "utf8");
const known: Coverage = { status: "known", files: [{ path: "a.ts", oldPaths: [], findings: 0, dropped: 0 }, { path: "b.ts", oldPaths: [], findings: 0, dropped: 0 }], binary: ["x.bin"], untracked: ["n.ts"] };
const finding = (n: number, extra: Partial<Finding> = {}): Finding => ({ path: "a.ts", line: n, side: "new", severity: "major", title: `t${n}`, evidence: "ev", impact: "imp", ...extra });
const fr = (items: Finding[], dropped: FindingsResult["dropped"] = []): FindingsResult => ({ items, dropped });

function build(body: string, o: { findings?: FindingsResult; code?: "FAILED" | "NO_VERDICT"; coverage?: Coverage; saveStatus?: SaveStatus; warnings?: string[]; pad?: number } = {}) {
  const findings = o.findings ?? fr([]);
  const structuredContent: Record<string, unknown> = {
    outcome: o.code === "FAILED" ? "failed" : o.code === "NO_VERDICT" ? "no_verdict" : "verdict", runId: "run-1", saved: true,
    verdict: o.code ? null : body, chairmanId: "claude",
    findings: findings.items.map((f, i) => ({ id: i + 1, ...f })), droppedCount: findings.dropped.length,
    findingsStatus: findings.parseError ? "parse_error" : "parsed", findingsResultStatus: "retained",
    selector: "worktree", baseSha: "b", headSha: "h", paths: [], policy: null, skippedMembers: [], stageFailures: [],
    usage: [{ big: "u".repeat(o.pad ?? 1) }], stageTimings: [{ big: "t" }], warnings: o.warnings ?? [],
  };
  if (o.code) structuredContent.code = o.code;
  const full: ToolResult = { ...(o.code ? { isError: true } : {}), content: [{ type: "text", text: body }], structuredContent };
  return { full, ctx: { findings, coverage: o.coverage ?? known, body, saveStatus: o.saveStatus ?? "saved" } };
}

/** Pads the (dropped) usage so JSON.stringify(full) is exactly `target` bytes. */
function padded(target: number) {
  const base = size(build("é😀", { pad: 1 }).full);
  return build("é😀", { pad: 1 + target - base });
}

/** Fills stageFailures so the zero-row summary leaves exactly `leave` bytes of room. */
function squeeze(full: ToolResult, ctx: Parameters<typeof limitReviewResult>[1], leave: number) {
  const sc = full.structuredContent as any;
  sc.stageFailures = [{ pad: "" }];
  const probe = limitReviewResult(full, { ...ctx, findings: fr([]) });
  sc.stageFailures = [{ pad: "p".repeat(MAX_RESULT_BYTES - size(probe) - leave) }];
}

describe("limitReviewResult", () => {
  it("returns the same object at exactly the cap and a summary one byte over", () => {
    let at = padded(MAX_RESULT_BYTES);
    expect(size(at.full)).toBe(MAX_RESULT_BYTES);
    expect(limitReviewResult(at.full, at.ctx)).toBe(at.full);
    at = padded(MAX_RESULT_BYTES + 1);
    expect(size(at.full)).toBe(MAX_RESULT_BYTES + 1);
    const out = limitReviewResult(at.full, at.ctx);
    expect(out).not.toBe(at.full);
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(out.content[0].text.startsWith("Partial review result")).toBe(true);
  });

  it("stays under the cap and parses back for emoji, accents, quotes, backslashes, newlines and control characters", () => {
    const nasty = '😀é"\\\n\u0001'.repeat(40_000);
    const { full, ctx } = build(nasty, { findings: fr([finding(1, { evidence: nasty, impact: nasty, title: nasty, fix: nasty })]) });
    const out = limitReviewResult(full, ctx);
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it("clips prose at a code-point boundary and counts the omitted bytes", () => {
    const s = "a".repeat(8_190) + "😀" + "tail";
    expect(clipBytes(s, 8_192)).toEqual({ text: "a".repeat(8_190), omitted: Buffer.byteLength(s) - 8_190 });
    const body = s + "z".repeat(300_000);
    const { full, ctx } = build(body);
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(sc.verdict).toBe("a".repeat(8_190));
    expect(/[\uD800-\uDFFF]/.test(sc.verdict)).toBe(false);
    const omitted = Buffer.byteLength(body) - 8_190;
    expect(sc.truncation.proseBytesOmitted).toBe(omitted);
    expect(out.content[0].text).toContain(`${omitted.toLocaleString("en-US")} bytes of review prose omitted.`);
    expect(out.content[0].text).toContain(`[... ${omitted.toLocaleString("en-US")} bytes of review prose omitted]`);
  });

  it("clips long row fields, names them and keeps the exact fields", () => {
    const f = finding(7, { title: "T".repeat(600), evidence: "E".repeat(2_000), endLine: 9, side: "old", severity: "blocker" });
    const { full, ctx } = build("x".repeat(300_000), { findings: fr([f]) });
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    const row = sc.findings[0];
    expect(Buffer.byteLength(row.evidence)).toBeLessThanOrEqual(1_024);
    expect(Buffer.byteLength(row.title)).toBeLessThanOrEqual(512);
    expect(row.clippedFields).toEqual(["title", "evidence"]);
    expect([row.path, row.side, row.line, row.endLine, row.severity]).toEqual([f.path, f.side, f.line, f.endLine, f.severity]);
    expect(out.content[0].text).toContain("(clipped: title, evidence)");
    expect(sc.truncation.findingsClipped).toBe(1);
    expect(out.content[0].text).toContain("1 shown with clipped fields.");
  });

  it("packs by priority: a row that does not fit is skipped and a later one keeps its original id", () => {
    const huge = finding(2, { title: "H", evidence: "e".repeat(1_024), impact: "i".repeat(1_024), fix: "f".repeat(1_024) });
    const { full, ctx } = build("x".repeat(300_000), { findings: fr([finding(1), huge, finding(3)]) });
    squeeze(full, ctx, 1_500);
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(sc.findings.map((r: any) => r.id)).toEqual([1, 3]);
    expect(sc.truncation.findingsOmitted).toBe(1);
    expect(sc.truncation.findingsReturned + sc.truncation.findingsOmitted).toBe(sc.truncation.findingsTotal);
    expect(out.content[0].text).toContain("Showing 2 of 3 grounded findings. 1 omitted.");
  });

  it("returns zero rows when none fit and still fits with the count line", () => {
    const fat = (n: number) => finding(n, { title: "t", evidence: "e".repeat(1_024), impact: "i".repeat(1_024), fix: "f".repeat(1_024) });
    const { full, ctx } = build("x".repeat(300_000), { findings: fr([fat(1), fat(2)]) });
    squeeze(full, ctx, 100);
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(sc.findings).toEqual([]);
    expect(sc.truncation.findingsReturned).toBe(0);
    expect(out.content[0].text).toContain("Showing 0 of 2 grounded findings. 2 omitted.");
  });

  it("drops stage failures then warnings, counted in diagnosticsOmitted, when the kept fields alone overflow", () => {
    const { full, ctx } = build("x".repeat(300_000), { warnings: Array.from({ length: 1_000 }, () => "w".repeat(512)) });
    (full.structuredContent as any).stageFailures = Array.from({ length: 5 }, (_, i) => ({ n: i }));
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(sc.stageFailures).toEqual([]);
    expect(sc.truncation.diagnosticsOmitted).toBeGreaterThan(5);
    expect(sc.warnings.length).toBeLessThan(1_000);
  });

  it("clips a long skipped-member reason and keeps the result under the cap with no findings", () => {
    const { full, ctx } = build("short");
    (full.structuredContent as any).skippedMembers = [{ memberId: "codex", reason: "é".repeat(150_000) }];
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(sc.skippedMembers[0].memberId).toBe("codex");
    expect(Buffer.byteLength(sc.skippedMembers[0].reason)).toBeLessThanOrEqual(512);
    expect(/[\uD800-\uDFFF]/.test(sc.skippedMembers[0].reason)).toBe(false);
  });

  it("trims skipped members and paths until the summary fits, counted in diagnosticsOmitted", () => {
    const { full, ctx } = build("short");
    const sc0 = full.structuredContent as any;
    sc0.skippedMembers = Array.from({ length: 1_000 }, (_, i) => ({ memberId: `m${i}`, reason: "r".repeat(600) }));
    sc0.paths = Array.from({ length: 1_000 }, (_, i) => `${i}`.padEnd(400, "p"));
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(sc.truncation.diagnosticsOmitted).toBe(2_000 - sc.skippedMembers.length - sc.paths.length);
    expect(sc.truncation.diagnosticsOmitted).toBeGreaterThan(0);
  });

  it("packs 5,000 findings quickly within the cap with correct ids and counts", () => {
    const items = Array.from({ length: 5_000 }, (_, i) => finding(i + 1, { evidence: "e".repeat(200), impact: "i".repeat(100) }));
    const { full, ctx } = build("x".repeat(300_000), { findings: fr(items) });
    const t0 = performance.now();
    const out = limitReviewResult(full, ctx);
    expect(performance.now() - t0).toBeLessThan(1_000);
    const sc = out.structuredContent as any;
    expect(size(out)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const ids = sc.findings.map((r: any) => r.id);
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => i + 1));
    expect(ids.length).toBeGreaterThan(100);
    expect(sc.truncation).toMatchObject({ findingsTotal: 5_000, findingsReturned: ids.length, findingsOmitted: 5_000 - ids.length });
    expect(out.content[0].text).toContain(`Showing ${ids.length} of 5000 grounded findings. ${5_000 - ids.length} omitted.`);
    expect(MAX_RESULT_BYTES - size(out)).toBeLessThan(2_000);
  }, 10_000);

  it("reports coverage totals, and nulls when unknown", () => {
    const a = build("x".repeat(300_000));
    expect((limitReviewResult(a.full, a.ctx).structuredContent as any).coverage).toEqual({ status: "known", fileCount: 2, omitted: { total: 2, binaryCount: 1, untrackedCount: 1 } });
    const b = build("x".repeat(300_000), { coverage: { status: "unknown", untracked: ["n"], recordedBinary: [] } });
    expect((limitReviewResult(b.full, b.ctx).structuredContent as any).coverage).toEqual({ status: "unknown", fileCount: null, omitted: { total: null, binaryCount: null, untrackedCount: null } });
  });

  it.each(["FAILED", "NO_VERDICT"] as const)("keeps %s, isError, a null verdict and a clipped message", (code) => {
    const { full, ctx } = build("boom ".repeat(100_000), { code });
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(out.isError).toBe(true);
    expect(sc.code).toBe(code);
    expect(sc.verdict).toBeNull();
    expect(Buffer.byteLength(sc.message)).toBeLessThanOrEqual(8_192);
    expect(out.content[0].text.startsWith(`${code}: Partial review result`)).toBe(true);
  });

  it("has no grounded list for a parse error", () => {
    const { full, ctx } = build("x".repeat(300_000), { findings: { items: [], dropped: [], parseError: "bad json" } });
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(sc.truncation.findingsTotal).toBe(0);
    expect(out.content[0].text).toContain(`No grounded findings list. ${sc.truncation.proseBytesOmitted.toLocaleString("en-US")} bytes of review prose omitted.`);
  });

  it.each(["saved", "no_save", "save_failed", "cancelled"] as const)("gives the %s recovery in text and structure", (saveStatus) => {
    const { full, ctx } = build("x".repeat(300_000), { saveStatus, warnings: ["could not save run: EACCES /secret", "kept warning"] });
    const out = limitReviewResult(full, ctx);
    const sc = out.structuredContent as any;
    expect(sc.recovery).toBe(RECOVERY[saveStatus]("run-1"));
    expect(out.content[0].text).toContain(sc.recovery);
    expect(sc.saved).toBe(saveStatus === "saved");
    expect(sc.saveStatus).toBe(saveStatus);
    expect(sc.runId).toBe("run-1");
    expect(sc).not.toHaveProperty("usage");
    expect(sc).not.toHaveProperty("stageTimings");
    expect(sc.warnings).toEqual(["kept warning"]);
    expect(JSON.stringify(out)).not.toContain("could not save run");
  });
});
