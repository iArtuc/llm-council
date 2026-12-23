// globalSetup of the cli-subprocess project: provides the launch-log path and checks the accounting once per run:
// at each watch-mode rerun (for the run that just ended, then the log is reset) and at teardown (for the last run).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { check, LAUNCH_CAP, summarize, type LaunchLine } from "./launch-log.js";

declare module "vitest" {
  export interface ProvidedContext { launchLog: string }
}

export default function setup(project: TestProject) {
  const dir = mkdtempSync(join(tmpdir(), "council-launches-"));
  const file = join(dir, "launches.jsonl");
  writeFileSync(file, "");
  project.provide("launchLog", file);
  project.onTestsRerun(() => {
    // A throw here would abort the rerun, so a watch-mode violation is reported on stderr instead.
    try { report(file); } catch (e) { process.stderr.write(`${(e as Error).message}\n`); } finally { writeFileSync(file, ""); }
  });
  return () => { try { report(file); } finally { rmSync(dir, { recursive: true, force: true }); } };
}

/** Prints and checks the launches logged since the last reset. */
function report(file: string) {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LaunchLine);
  const s = summarize(lines);
  const alive = lines.filter((l) => { try { process.kill(-l.pid, 0); return true; } catch { return false; } });
  process.stdout.write(`cli-subprocess launches: ${s.count}/${LAUNCH_CAP}, peak concurrency ${s.peak}, watchdog kills ${s.watchdogKills}, leftover children ${alive.length}\n`);
  if (alive.length) throw new Error(`cli-subprocess left ${alive.length} child process group(s) alive`);
  check(s);
}
