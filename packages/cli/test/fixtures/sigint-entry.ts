// Test fixture (not the shipped entry): the real main() through the shared exit wrapper, with a fake doctor
// that announces READY on stderr and then waits for the run's abort signal, so a test can send a real SIGINT.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitWhenDone } from "../../src/cli-process.js";
import { main } from "../../src/main.js";
import { realDeps } from "../../src/run.js";

const policyHome = mkdtempSync(join(tmpdir(), "council-sigint-pol-"));
process.on("exit", () => rmSync(policyHome, { recursive: true, force: true }));

exitWhenDone(main(process.argv.slice(2), {
  ...realDeps,
  policyHome,
  roster: () => { throw new Error("no roster in the SIGINT fixture"); },
  doctor: async (ids, signal) => {
    // A pending promise and a signal listener hold no ref: without this timer Node exits 0 once stdin hits EOF.
    const keepAlive = setInterval(() => {}, 60_000);
    process.stderr.write("READY\n");
    if (!signal.aborted) await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
    clearInterval(keepAlive);
    return ids.map((memberId) => ({ memberId, ok: false, error: "aborted" }));
  },
}));
