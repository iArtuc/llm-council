// Test-only server for the owner's manual browser check: the real page over two slow,
// abort-aware stub members. No CLI is reached (the entry sets PATH=/nonexistent itself); saves are counted, not written.
//   pnpm exec tsx packages/web/test/fixtures/lifecycle-server.ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mockMember, type CouncilEvent } from "@council/engine";
import { buildApp } from "../../src/app.js";
import { missingReadiness, readyReadiness } from "../helpers/readiness.js";

export const stubTranscript = (runId = "stub-run", outcome = "verdict") => ({
  runId, question: "q", answers: { a: "answer a", b: "answer b" }, states: {}, leaderboard: [], debateRounds: [],
  chairmanId: "a", verdict: "stub verdict", errors: [], outcome,
}) as any;

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  t.unref();
  signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

const slowCouncil = (stepMs: number) => async function* (opts: { signal?: AbortSignal; runId?: string }): AsyncGenerator<CouncilEvent> {
  const signal = opts.signal ?? new AbortController().signal;
  const ids = ["a", "b"];
  yield { type: "stage_start", stage: "answer", members: ids } as any;
  for (const id of ids) yield { type: "member_start", stage: "answer", memberId: id } as any;
  for (let i = 0; i < 5 && !signal.aborted; i++) {
    for (const id of ids) yield { type: "member_chunk", stage: "answer", memberId: id, text: `${id}${i} ` } as any;
    await sleep(stepMs, signal);
  }
  if (signal.aborted) {
    for (const id of ids) yield { type: "member_error", stage: "answer", memberId: id, kind: "cancelled", message: "cancelled" } as any;
    yield { type: "done", transcript: stubTranscript(opts.runId, "cancelled") };
    return;
  }
  for (const id of ids) yield { type: "member_answer", stage: "answer", memberId: id, text: `answer ${id}` } as any;
  yield { type: "done", transcript: stubTranscript(opts.runId) };
};

/** `readiness-skip`: the real engine over instant stub members, with every local model missing, so a browser
 *  POST with a local member shows the skip and a single-member answer. */
export function buildLifecycleFixture({ stepMs = 1000, scenario = process.env.FIXTURE_SCENARIO }: { stepMs?: number; scenario?: string } = {}) {
  const saves = { count: 0 };
  const skip = scenario === "readiness-skip";
  const app = buildApp({
    policyHome: mkdtempSync(join(tmpdir(), "council-fixture-pol-")),
    doctor: async (ids) => ids.map((memberId) => ({ memberId, ok: true })) as any,
    readiness: (skip ? missingReadiness : readyReadiness) as any,
    buildRoster: (skip ? (ids: string[]) => ids.map((id) => mockMember({ id, respond: () => `answer from ${id}` })) : () => []) as any,
    ...(skip ? {} : { runCouncil: slowCouncil(stepMs) as any }),
    saveRun: (async (record: { runId: string }) => {
      saves.count++;
      console.error(`[fixture] save #${saves.count}: ${record.runId}`);
      return { jsonPath: "", mdPath: "" };
    }) as any,
  });
  return { app, saves };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.env.COUNCIL_WEB_SAVE = "1";
  process.env.PATH = "/nonexistent"; // set here, not on the command line, where it would hide pnpm
  const { app } = buildLifecycleFixture();
  const port = Number(process.env.PORT ?? 4100);
  app.listen({ port, host: "127.0.0.1" }).then(() => console.error(`[fixture] http://127.0.0.1:${port}`));
}
