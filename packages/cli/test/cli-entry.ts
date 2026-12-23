// Test-only CLI entry for subprocess tests: the real main() with the workspace-policy home injected,
// so a test never reads the account's real policy store. The shipped entry (src/index.ts) has no such hook.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitWhenDone } from "../src/cli-process.js";
import { main } from "../src/main.js";
import { realDeps } from "../src/run.js";

const given = process.env.COUNCIL_TEST_POLICY_HOME;
const policyHome = given || mkdtempSync(join(tmpdir(), "council-test-pol-")); // empty: no policy exists
if (!given) process.on("exit", () => rmSync(policyHome, { recursive: true, force: true }));
exitWhenDone(main(process.argv.slice(2), { ...realDeps, policyHome }));
