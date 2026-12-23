import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const live = new Set<string>();
// Backstop for calls still running (or never iterated) when the process exits.
process.on("exit", () => { for (const d of live) rmSync(d, { recursive: true, force: true }); });

/**
 * Write a JSON schema to a private per-call temp file (for CLIs whose schema flag only
 * takes a path). The caller runs `cleanup()` when the call ends.
 */
export function schemaFile(schema: Record<string, unknown>): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "council-schema-")); // mode 0700
  live.add(dir);
  const path = join(dir, "schema.json");
  writeFileSync(path, JSON.stringify(schema), { mode: 0o600 });
  return { path, cleanup: () => { live.delete(dir); rmSync(dir, { recursive: true, force: true }); } };
}
