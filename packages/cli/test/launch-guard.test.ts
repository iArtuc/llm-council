import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(__dirname, "../../..");
const CHILD_HELPER = "packages/cli/test/helpers/cli-child.ts";
// Written split so this file does not match its own patterns.
const SPAWN_TARGETS = [/cli-entry\.ts/, /src\/index\.ts/, /fixtures\/[\w.-]*entry/, /review-eval-stub-entry/, /Stdio[C]lientTransport/];
const SKIP = new Set(["packages/cli/test/cli-entry.ts", "packages/cli/test/launch-guard.test.ts"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "node_modules") return [];
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}
const tests = readdirSync(join(ROOT, "packages")).map((p) => join(ROOT, "packages", p, "test")).filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } }).flatMap(files);

describe("launch guard", () => {
  it("only the child helper names a CLI entry, and only .subprocess tests import it", () => {
    const bad: string[] = [];
    for (const f of tests) {
      const rel = relative(ROOT, f);
      if (SKIP.has(rel) || rel.startsWith("packages/cli/test/fixtures/")) continue;
      const src = readFileSync(f, "utf8");
      if (rel !== CHILD_HELPER) for (const re of SPAWN_TARGETS) if (re.test(src)) bad.push(`${rel} names ${re}`);
      if (/helpers\/cli-child/.test(src) && !rel.endsWith(".subprocess.test.ts")) bad.push(`${rel} imports the child helper`);
    }
    expect(bad).toEqual([]);
  });
});
