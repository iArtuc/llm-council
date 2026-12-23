import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileCaptureError, captureFiles, captureFilesAsync, formatFileOverflow, formatFilePreview, readContained, readContainedAsync, isOverSize } from "../src/file-capture.js";

let raw: string;
let ws: string;
beforeEach(() => {
  raw = mkdtempSync(join(tmpdir(), "fc-"));
  ws = realpathSync(raw);
  for (const d of ["src", "test", "docs"]) mkdirSync(join(ws, d));
});
afterEach(() => rmSync(raw, { recursive: true, force: true }));
const w = (p: string, c: string | Buffer) => writeFileSync(join(ws, p), c);
const msg = (args: string[], cwd = ws): string => {
  try { captureFiles(args, cwd, ws); } catch (e) { return (e as Error).message; }
  return "no error";
};

describe("captureFiles", () => {
  it("frames files in argument order with byte and char counts", () => {
    w("src/impl.ts", "é😀\r\nx"); w("test/impl.test.ts", "t\n"); w("docs/b spec.md", "");
    const c = captureFiles(["impl.ts", "../test/impl.test.ts", "../docs/b spec.md"], join(ws, "src"), ws);
    expect(c.files).toEqual([
      { path: "src/impl.ts", bytes: 9, chars: 6 }, { path: "test/impl.test.ts", bytes: 2, chars: 2 }, { path: "docs/b spec.md", bytes: 0, chars: 0 },
    ]);
    expect(c.artifact).toBe('=== FILE "src/impl.ts" (9 bytes, 6 chars) ===\né😀\r\nx\n=== FILE "test/impl.test.ts" (2 bytes, 2 chars) ===\nt\n\n=== FILE "docs/b spec.md" (0 bytes, 0 chars) ===\n\n');
    expect(c.chars).toBe(c.artifact.length);
  });
  it("accepts absolute paths, including through a symlinked parent above the workspace", () => {
    w("src/a.ts", "a");
    expect(captureFiles([join(ws, "src/a.ts")], ws, ws).files[0].path).toBe("src/a.ts");
    const viaRaw = join(raw, "src/a.ts"); // non-realpath'd form (macOS /var -> /private/var)
    expect(captureFiles([viaRaw], ws, ws).files[0].path).toBe("src/a.ts");
  });
  it("JSON-escapes the label and keeps a BOM", () => {
    w('q"\\.txt', "﻿hi");
    const c = captureFiles(['q"\\.txt'], ws, ws);
    expect(c.artifact.startsWith('=== FILE "q\\"\\\\.txt" (5 bytes, 3 chars) ===\n﻿hi')).toBe(true);
  });
  it("counts the framing against the limit", () => {
    w("a.txt", "x".repeat(23951));
    expect(captureFiles(["a.txt"], ws, ws)).toMatchObject({ chars: 24000, overLimit: false });
    w("a.txt", "x".repeat(23952));
    const c = captureFiles(["a.txt"], ws, ws);
    expect(c.chars).toBe(24001);
    expect(formatFileOverflow(c, 24000)).toBe("file artifact is 24001 chars including headers (limit 24000). Remove a --file and retry.");
  });
  it("does not read a file over the byte bound", () => {
    w("big.txt", Buffer.alloc(72001, 0x78));
    const c = captureFiles(["big.txt"], ws, ws);
    expect(c.overLimit).toBe(true);
    const p = formatFilePreview(c, 24000);
    expect(p).toContain('"big.txt"  72001 bytes, over limit');
    expect(p.endsWith("size: over limit / 24000")).toBe(true);
    expect(formatFileOverflow(c, 24000)).toBe('--file "big.txt": 72001 bytes, over the 24000-char limit. Remove a --file and retry.');
  });
  it("rejects each unsafe input naming the argument", () => {
    mkdirSync(join(ws, "nested")); execFileSync("git", ["init", "-q", join(ws, "nested")]); w("nested/n.ts", "n");
    w("real.ts", "r"); symlinkSync(join(ws, "real.ts"), join(ws, "link.ts"));
    symlinkSync(join(ws, "src"), join(ws, "linkdir")); w("src/s.ts", "s");
    w("nul.bin", Buffer.from([0x61, 0, 0x62])); w("bad.txt", Buffer.from([0xc3, 0x28]));
    execFileSync("/usr/bin/mkfifo", [join(ws, "fifo")]);
    expect(msg(["../../x.ts"], join(ws, "src"))).toBe('--file "../../x.ts": outside the workspace');
    expect(msg(["nested/n.ts"])).toContain("in a nested git workspace");
    expect(msg(["link.ts"])).toContain("symlink");
    expect(msg(["linkdir/s.ts"])).toContain("symlinked directory");
    expect(msg(["nul.bin"])).toContain("binary (NUL byte)");
    expect(msg(["bad.txt"])).toContain("invalid UTF-8");
    expect(msg(["fifo"])).toContain("not a regular file");
    expect(msg(["missing.md"])).toBe('--file "missing.md": cannot read (ENOENT)');
    linkSync(join(ws, "real.ts"), join(ws, "hard.ts"));
    expect(msg(["real.ts", "hard.ts"])).toBe('--file "hard.ts": duplicate of --file "real.ts"');
    expect(msg(["real.ts", "./real.ts"])).toContain("duplicate of --file");
  });
  it("treats a case alias as a duplicate on a case-insensitive filesystem", () => {
    w("a.txt", "a");
    if (!existsSync(join(ws, "A.TXT"))) return;
    expect(msg(["a.txt", "A.TXT"])).toContain("duplicate of --file");
  });
  it("previews one row per file then the size line", () => {
    w("a.ts", "x".repeat(12)); w("b spec.md", "yy");
    const c = captureFiles(["a.ts", "b spec.md"], ws, ws);
    expect(formatFilePreview(c, 24000)).toBe(`"a.ts"  12 bytes, 12 chars\n"b spec.md"  2 bytes, 2 chars\nsize: ${c.chars} / 24000 (with headers)`);
  });
  it("checks the literal components before normalizing", () => {
    w("real.ts", "r"); symlinkSync(join(ws, "src"), join(ws, "linkdir"));
    expect(msg(["missing-dir/../real.ts"])).toBe('--file "missing-dir/../real.ts": cannot read (ENOENT)');
    expect(msg(["linkdir/../real.ts"])).toBe('--file "linkdir/../real.ts": symlinked directory');
    expect(msg(["real.ts/../real.ts"])).toBe('--file "real.ts/../real.ts": cannot read (ENOTDIR)');
    expect(captureFiles(["./src/./../docs/../real.ts"], ws, ws).files[0].path).toBe("real.ts");
    expect(msg(["src/.."])).toContain("not a regular file");
    expect(msg(["../nope/x.ts"])).toBe('--file "../nope/x.ts": outside the workspace');
  });
  it("refuses when a parent directory is swapped for a symlink after the walk", () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), "fc-out-")));
    try {
      writeFileSync(join(out, "a.ts"), "SECRET"); w("src/a.ts", "a");
      const swap = () => { renameSync(join(ws, "src"), join(ws, "src-old")); symlinkSync(out, join(ws, "src")); };
      let e: unknown;
      try { captureFiles(["src/a.ts"], ws, ws, { afterWalk: swap }); } catch (x) { e = x; }
      expect((e as Error)?.message).toBe('--file "src/a.ts": path changed while reading');
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
  it("stops keeping file bodies once the bundle cannot fit, but keeps exact counts", () => {
    for (const n of ["a", "b", "c", "d"]) w(`${n}.txt`, "x".repeat(20000));
    const c = captureFiles(["a.txt", "b.txt", "c.txt", "d.txt"], ws, ws);
    expect(c.artifact).toBe("");
    expect(c.files).toEqual([]);
    expect(c.overLimit).toBe(false);
    expect(c.rows.map((r) => r.chars)).toEqual([20000, 20000, 20000, 20000]);
    const header = (n: string) => `=== FILE "${n}.txt" (20000 bytes, 20000 chars) ===\n`.length;
    expect(c.chars).toBe(4 * (20001 + header("a")));
    expect(formatFileOverflow(c, 24000)).toBe(`file artifact is ${c.chars} chars including headers (limit 24000). Remove a --file and retry.`);
    expect(formatFilePreview(c, 24000).endsWith(`size: ${c.chars} / 24000 (with headers)`)).toBe(true);
    w("e.txt", Buffer.from([0xc3, 0x28]));
    expect(msg(["a.txt", "b.txt", "e.txt"])).toContain("invalid UTF-8");
  });
});

describe("captureFiles with a flag label", () => {
  it("names the given flag in errors and overflow advice, and --file by default", () => {
    w("a.md", "x");
    const label = (args: string[]): string => { try { captureFiles(args, ws, ws, {}, "--context-file"); } catch (e) { return (e as Error).message; } return "no error"; };
    expect(label(["nope.md"])).toMatch(/^--context-file "nope.md": cannot read/);
    expect(label(["a.md", "./a.md"])).toBe('--context-file "./a.md": duplicate of --context-file "a.md"');
    expect(msg(["a.md", "./a.md"])).toBe('--file "./a.md": duplicate of --file "a.md"');
    const over = captureFiles(["a.md"], ws, ws);
    expect(formatFileOverflow({ ...over, chars: 25000 }, 24000, "--context-file")).toBe("file artifact is 25000 chars including headers (limit 24000). Remove a --context-file and retry.");
    expect(formatFileOverflow({ ...over, chars: 25000 }, 24000)).toContain("Remove a --file and retry.");
  });
});

describe("captureFilesAsync", () => {
  const amsg = async (args: string[], flag = "contextFiles"): Promise<string> => {
    try { await captureFilesAsync(args, ws, ws, {}, flag); } catch (e) { expect(e).toBeInstanceOf(FileCaptureError); return (e as Error).message; }
    return "no error";
  };
  it("matches captureFiles on the same args", async () => {
    w("src/a.ts", "é😀"); w("docs/b.md", "text\n");
    const args = ["src/a.ts", "docs/b.md"];
    const want = captureFiles(args, ws, ws);
    const got = await captureFilesAsync(args, ws, ws, {});
    expect({ artifact: got.artifact, files: got.files, rows: got.rows, chars: got.chars }).toEqual({ artifact: want.artifact, files: want.files, rows: want.rows, chars: want.chars });
  });
  it("refuses symlinks, outside paths, nested git repos and duplicates, naming the flag", async () => {
    w("a.md", "a"); symlinkSync(join(ws, "a.md"), join(ws, "link.md"));
    mkdirSync(join(ws, "nested")); execFileSync("git", ["init", "-q", join(ws, "nested")]); w("nested/n.md", "n");
    for (const args of [["link.md"], ["../x"], ["nested/n.md"], ["a.md", "a.md"]]) expect(await amsg(args)).toMatch(/^contextFiles "/);
  });
  it("rejects with an AbortError when aborted before the call, reading nothing", async () => {
    w("a.md", "a");
    const ac = new AbortController(); ac.abort();
    let walked = 0;
    await expect(captureFilesAsync(["a.md"], ws, ws, { signal: ac.signal, afterWalk: () => { walked++; } })).rejects.toMatchObject({ name: "AbortError" });
    expect(walked).toBe(0);
  });
  it("rejects with an AbortError when aborted between files", async () => {
    w("a.md", "a"); w("b.md", "b");
    const ac = new AbortController();
    let walked = 0;
    await expect(captureFilesAsync(["a.md", "b.md"], ws, ws, { signal: ac.signal, afterWalk: () => { if (++walked === 1) ac.abort(); } })).rejects.toMatchObject({ name: "AbortError" });
  });
  it("rejects with an AbortError when aborted during the last file's read", async () => {
    w("a.md", "a");
    const probe = await open(join(ws, "a.md"));
    const proto = Object.getPrototypeOf(probe) as { read: (...a: unknown[]) => Promise<unknown> };
    await probe.close();
    const ac = new AbortController();
    const real = proto.read;
    const spy = vi.spyOn(proto, "read").mockImplementation(function (this: unknown, ...a: unknown[]) { ac.abort(); return real.apply(this, a); });
    try {
      await expect(captureFilesAsync(["a.md"], ws, ws, { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });
});

describe("contained reader", () => {
  const err = (arg: string): string => { try { readContained(arg, ws, ws); } catch (e) { expect(e).toBeInstanceOf(FileCaptureError); return (e as Error).message; } return "no error"; };
  it("returns the exact bytes, text and exec bit of a regular file", () => {
    w("src/a.ts", "é\r\nx"); w("src/run.sh", "#!/bin/sh\n"); chmodSync(join(ws, "src/run.sh"), 0o755);
    const r = readContained("src/a.ts", ws, ws);
    expect(isOverSize(r)).toBe(false);
    expect(r).toMatchObject({ label: "src/a.ts", text: "é\r\nx", executable: false });
    expect((r as { buf: Buffer }).buf).toEqual(Buffer.from("é\r\nx"));
    expect(readContained("src/run.sh", ws, ws)).toMatchObject({ executable: true });
  });
  it("refuses each unsafe input with a FileCaptureError naming the path", () => {
    mkdirSync(join(ws, "nested")); execFileSync("git", ["init", "-q", join(ws, "nested")]); w("nested/n.ts", "n");
    mkdirSync(join(ws, ".git")); w(".git/config", "c");
    w("real.ts", "r"); symlinkSync(join(ws, "real.ts"), join(ws, "link.ts"));
    symlinkSync(join(ws, "src"), join(ws, "linkdir")); w("src/s.ts", "s");
    w("nul.bin", Buffer.from([0x61, 0, 0x62])); w("bad.txt", Buffer.from([0xc3, 0x28]));
    execFileSync("/usr/bin/mkfifo", [join(ws, "fifo")]);
    expect(err("link.ts")).toContain('"link.ts"');
    expect(err("link.ts")).toContain("symlink");
    expect(err("linkdir/s.ts")).toContain("symlinked directory");
    expect(err("nested/n.ts")).toContain("nested git");
    expect(err(".git/config")).toContain("inside .git");
    expect(err("src/.GIT/x")).toContain("inside .git");
    expect(err("fifo")).toContain("not a regular file");
    expect(err("nul.bin")).toContain("binary (NUL byte)");
    expect(err("bad.txt")).toContain("invalid UTF-8");
  });
  it("returns only the size of a 72,001-byte file", () => {
    w("big.txt", "x".repeat(72_001));
    const r = readContained("big.txt", ws, ws);
    expect(isOverSize(r)).toBe(true);
    expect(r).toEqual({ label: "big.txt", bytes: 72_001 });
  });
  it("the async reader rejects with an AbortError when aborted before or during the read", async () => {
    w("a.md", "a");
    const before = new AbortController(); before.abort();
    await expect(readContainedAsync("a.md", ws, ws, { signal: before.signal })).rejects.toMatchObject({ name: "AbortError" });
    const during = new AbortController();
    await expect(readContainedAsync("a.md", ws, ws, { signal: during.signal, afterWalk: () => during.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(await readContainedAsync("a.md", ws, ws)).toMatchObject({ text: "a" });
  });
});

describe("budget and report ids", () => {
  it("frames reports R1, R2 in argument order", () => {
    w("a.txt", "one"); w("b.txt", "é");
    const c = captureFiles(["a.txt", "b.txt"], ws, ws, {}, "--file", { budget: 500, reportIds: true });
    expect(c.artifact).toBe('=== REPORT R1 FILE "a.txt" (3 bytes, 3 chars) ===\none\n=== REPORT R2 FILE "b.txt" (2 bytes, 1 chars) ===\né\n');
    expect(c.files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
  });
  it("refuses a bundle over the budget and names the total (sync and async)", async () => {
    w("a.txt", "x".repeat(400)); w("b.txt", "y".repeat(100));
    const c = captureFiles(["a.txt", "b.txt"], ws, ws, {}, "--file", { budget: 500, reportIds: true });
    expect(c.artifact).toBe("");
    expect(c.chars).toBeGreaterThan(500);
    expect(formatFileOverflow(c, 500)).toContain(`${c.chars} chars`);
    expect(formatFileOverflow(c, 500)).toContain("limit 500");
    const a = await captureFilesAsync(["a.txt", "b.txt"], ws, ws, {}, "--file", { budget: 500, reportIds: true });
    expect(a).toEqual(c);
    const fits = captureFiles(["a.txt"], ws, ws, {}, "--file", { budget: c.chars - 100, reportIds: true });
    expect(fits.artifact).not.toBe("");
  });
  it("is byte-identical with no options", () => {
    w("a.txt", "one");
    expect(captureFiles(["a.txt"], ws, ws).artifact).toBe('=== FILE "a.txt" (3 bytes, 3 chars) ===\none\n');
    expect(captureFiles(["a.txt"], ws, ws, {}, "--file", {})).toEqual(captureFiles(["a.txt"], ws, ws));
  });
});
