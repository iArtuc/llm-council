import { describe, it, expect } from "vitest";
import { runCouncil } from "../src/council.js";
import { mockMember } from "../src/adapters/mock.js";
import { openingPrompt, rankArtifactExcerpt, soloDiffPrompt } from "../src/modes.js";
import { clip } from "../src/prompts.js";
import { RANK_ARTIFACT_CLIP_CHARS } from "../src/config.js";

const PATCH = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " const a = 1;", "+const risky = eval(x);", " export {};", ""].join("\n");

async function run(n: number, extra: Record<string, unknown>) {
  const received: string[] = [];
  const members = Array.from({ length: n }, (_, i) =>
    mockMember({ id: `m${i}`, respond: (p) => { received.push(p); return "an answer"; } }),
  );
  for await (const _ of runCouncil({ question: "Q?", members, rounds: 0, chairman: { mode: "voted" }, timeoutMs: 1000, ...extra } as any)) void _;
  return received;
}

describe("opening prompt", () => {
  for (const mode of ["review", "critique"] as const) {
    it(`${mode}: equals the answer prompt every member received, with and without context files`, async () => {
      for (const contextFiles of [true, false]) {
        const input = { mode, question: "Q?", artifact: PATCH, contextFiles, findingsPatch: PATCH };
        const received = await run(3, { ...input, artifactKind: "git-diff" });
        const want = openingPrompt(input);
        expect(received.slice(0, 3)).toEqual([want, want, want]);
        expect(want.includes("SUPPLEMENTAL CONTEXT")).toBe(contextFiles);
      }
    });
  }

  it("solo review starts with the soloDiffPrompt text and matches the received prompt", async () => {
    const input = { mode: "review" as const, question: "Q?", artifact: PATCH, contextFiles: true, findingsPatch: PATCH, solo: true };
    const received = await run(1, { ...input, soloReview: true, artifactKind: "git-diff" });
    const want = openingPrompt(input);
    expect(received[0]).toBe(want);
    expect(want.startsWith(soloDiffPrompt("review", "Q?", PATCH))).toBe(true);
  });

  it("rank excerpt equals clip at 8000 units and appears verbatim in the rank prompt", async () => {
    const artifact = "a".repeat(RANK_ARTIFACT_CLIP_CHARS - 1) + "😀" + "tail";
    const excerpt = rankArtifactExcerpt(artifact);
    expect(excerpt).toBe(clip(artifact, 8000));
    const received = await run(3, { mode: "review", artifact });
    const rank = received.filter((p) => p.includes("anonymized responses"));
    expect(rank.length).toBeGreaterThan(0);
    for (const p of rank) expect(p.includes(excerpt)).toBe(true);
  });
});
