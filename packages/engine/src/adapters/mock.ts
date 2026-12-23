import { CouncilMember, MemberError, MemberId } from "../types.js";

export interface MockSpec {
  id: MemberId;
  name?: string;
  /** Return the full text to stream, or throw a MemberError to simulate failure. */
  respond: (prompt: string) => string;
  /** Characters per yielded chunk (default: whole string at once). */
  chunkSize?: number;
}

export function mockMember(spec: MockSpec): CouncilMember {
  return {
    id: spec.id,
    name: spec.name ?? spec.id,
    async *ask(prompt: string, signal: AbortSignal): AsyncIterable<string> {
      // Mirror spawnStream: an aborted signal surfaces as "cancelled" (runMember reclassifies
      // an internal-timeout abort to "timeout"). Keeping this faithful prevents the timeout/
      // cancelled mislabel from slipping past tests again.
      if (signal.aborted) throw new MemberError(spec.id, "cancelled", "aborted");
      const text = spec.respond(prompt); // may throw MemberError
      const size = spec.chunkSize ?? (text.length || 1);
      for (let i = 0; i < text.length; i += size) {
        yield text.slice(i, i + size);
      }
    },
  };
}

/** A canned member that speaks every council protocol (answer, rank ballot, debate JSON,
 *  chairman, eval judge) without spawning anything. Backs `--dry-run` and tests. */
export function dryRunMember(id: MemberId): CouncilMember {
  return mockMember({
    id,
    respond: (prompt) => {
      // Match on each protocol's JSON keys / role line so every mode's prompt variant is covered.
      if (prompt.includes("You are grading")) {
        const labels = [...prompt.matchAll(/### Candidate ([A-J])/g)].map((m) => m[1]);
        return JSON.stringify({ scores: Object.fromEntries(labels.map((l, i) => [l, Math.max(1, 8 - i)])) });
      }
      if (prompt.includes('"ranking"')) {
        const labels = [...new Set([...prompt.matchAll(/### Response ([A-J])/g)].map((m) => m[1]))];
        return JSON.stringify({ ranking: labels, critiques: Object.fromEntries(labels.map((l) => [l, "ok"])) });
      }
      // A review-findings prompt (solo reviewer or diff chairman), matched on the instruction text (not a quotable `{"findings"`):
      // prose plus the required empty findings block.
      if (prompt.includes("Cite only lines that appear in the diff.")) {
        const prose = /chairman/i.test(prompt) ? `VERDICT (dry run, chair ${id}): a synthesized answer.` : `${id} dry-run review.`;
        return `${prose}\n\n\`\`\`json\n{"findings": []}\n\`\`\``;
      }
      if (prompt.includes('"rebuttal"')) return JSON.stringify({ rebuttal: "none", revised: `${id} revised dry-run answer.` });
      if (/chairman/i.test(prompt)) return `VERDICT (dry run, chair ${id}): a synthesized answer.`;
      return `${id} dry-run answer.`;
    },
  });
}
