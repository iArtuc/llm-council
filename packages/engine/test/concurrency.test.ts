import { describe, it, expect } from "vitest";

import { runCouncil } from "../src/council.js";
import { CouncilMember, MemberError } from "../src/types.js";

/** Tracks concurrent ask() executions per key and remembers the peak. */
function makeTracker() {
  const active: Record<string, number> = {};
  const peak: Record<string, number> = {};
  return {
    enter(key: string) {
      active[key] = (active[key] ?? 0) + 1;
      peak[key] = Math.max(peak[key] ?? 0, active[key]);
    },
    exit(key: string) {
      active[key] = (active[key] ?? 1) - 1;
    },
    peak,
  };
}

function gatedMember(
  id: string,
  group: string | undefined,
  tracker: ReturnType<typeof makeTracker>,
  key: string,
): CouncilMember {
  return {
    id,
    name: id,
    concurrencyGroup: group,
    async *ask(_prompt: string, signal: AbortSignal): AsyncIterable<string> {
      if (signal.aborted) throw new MemberError(id, "cancelled", "aborted");
      tracker.enter(key);
      try {
        await new Promise((r) => setTimeout(r, 40));
        yield "ok";
      } finally {
        tracker.exit(key);
      }
    },
  };
}

describe("stage concurrency gate", () => {
  it("serializes members sharing a concurrency group, but runs others in parallel", async () => {
    const tracker = makeTracker();
    const members = [
      gatedMember("g1", "ollama", tracker, "ollama"),
      gatedMember("g2", "ollama", tracker, "ollama"),
      gatedMember("f1", undefined, tracker, "free"),
      gatedMember("f2", undefined, tracker, "free"),
    ];

    const events = runCouncil({
      question: "hi",
      members,
      rounds: 0, // answer stage only — that's where members run concurrently
      chairman: { mode: "fixed", id: "f1" },
      timeoutMs: 5000,
    });
    for await (const _ of events) {
      /* drain */
    }

    // Two members in the same group never load at once…
    expect(tracker.peak["ollama"]).toBe(1);
    // …while ungrouped members still answer in parallel.
    expect(tracker.peak["free"]).toBe(2);
  });
});

/**
 * Answers instantly; on the rank prompt waits `rankDelay` ms (tracked for overlap)
 * then returns a valid ballot, or fails if `failRank`.
 */
function rankingMember(
  id: string,
  group: string | undefined,
  rankDelay: number,
  tracker: ReturnType<typeof makeTracker>,
  failRank = false,
): CouncilMember {
  return {
    id,
    name: id,
    concurrencyGroup: group,
    async *ask(prompt: string, signal: AbortSignal): AsyncIterable<string> {
      if (signal.aborted) throw new MemberError(id, "cancelled", "aborted");
      if (prompt.includes("council chairman")) {
        yield `VERDICT by ${id}`;
        return;
      }
      if (!prompt.includes("Rank them best-first")) {
        yield `ans-${id}`;
        return;
      }
      const key = group ?? "free";
      tracker.enter(key);
      try {
        await new Promise((r) => setTimeout(r, rankDelay));
      } finally {
        tracker.exit(key);
      }
      if (failRank) throw new MemberError(id, "exit", "rank down");
      const labels = [...prompt.matchAll(/### Response ([A-J])/g)].map((m) => m[1]);
      const critiques = labels.map((l) => `"${l}":"ok"`).join(",");
      yield `{"ranking":${JSON.stringify(labels)},"critiques":{${critiques}}}`;
    },
  };
}

describe("rank stage concurrency", () => {
  it("ranks reviewers in parallel, keeps ollama serialized, and reports ballots in member order", async () => {
    const tracker = makeTracker();
    // Completion order is the reverse of member order (slowest first).
    const members = [
      rankingMember("a", undefined, 160, tracker),
      rankingMember("b", undefined, 120, tracker),
      rankingMember("c", undefined, 80, tracker, true), // fails; others must still rank
      rankingMember("d", undefined, 40, tracker),
      rankingMember("l1", "ollama", 40, tracker),
      rankingMember("l2", "ollama", 40, tracker),
    ];

    const events: any[] = [];
    for await (const e of runCouncil({
      question: "Q",
      members,
      rounds: 0,
      chairman: { mode: "fixed", id: "a" },
      timeoutMs: 5000,
      shuffle: (x) => x,
    })) events.push(e);

    expect(tracker.peak["free"]).toBe(4);
    expect(tracker.peak["ollama"]).toBe(1);

    const rankings = events.find((e) => e.type === "rankings");
    expect(rankings.ballots.map((b: any) => b.reviewer)).toEqual(["a", "b", "d", "l1", "l2"]);
    const done = events.find((e) => e.type === "done");
    expect(done.transcript.states.c).toBe("failed");
    expect(done.transcript.errors.filter((x: any) => x.stage === "rank").map((x: any) => x.memberId)).toEqual(["c"]);
    // Every reviewer gets exactly one member_start and one terminal in the rank stage.
    for (const m of members) {
      const evs = events.filter((e) => e.stage === "rank" && e.memberId === m.id);
      expect(evs.map((e) => e.type)).toEqual(["member_start", m.id === "c" ? "member_error" : "member_answer"]);
    }
  });
});

describe("member_start waits for the spawn", () => {
  // Reports its spawn after `queueMs` (a spawn-slot wait), then answers; never spawns if aborted first.
  function slotMember(id: string, queueMs: number, log: string[]): CouncilMember {
    return {
      id, name: id, reportsSpawn: true,
      async *ask(_p, signal, opts) {
        await new Promise((r) => setTimeout(r, queueMs));
        if (signal.aborted) throw new MemberError(id, "cancelled", "aborted while queued");
        log.push(`spawn:${id}`);
        opts?.onSpawn?.();
        yield `answer from ${id}`;
      },
    };
  }

  it("emits member_start only once the member's process spawns, and once per member", async () => {
    const log: string[] = [];
    const members = [slotMember("a", 5, log), slotMember("b", 60, log), slotMember("c", 5, log)];
    for await (const e of runCouncil({ question: "q", members, rounds: 0, chairman: { mode: "fixed", id: "a" }, timeoutMs: 5000 })) {
      if (e.type === "member_start" && e.stage === "answer") log.push(`start:${e.memberId}`);
    }
    // Each start follows its own spawn; b's start is not emitted while it waits for a slot.
    for (const id of ["a", "b", "c"]) expect(log.indexOf(`start:${id}`)).toBeGreaterThan(log.indexOf(`spawn:${id}`));
    expect(log.indexOf("start:b")).toBeGreaterThan(log.indexOf("start:c"));
    expect(log.filter((l) => l.startsWith("start:"))).toHaveLength(3);
  });

  it("a member cancelled before it spawns gets member_error with no member_start", async () => {
    const ctrl = new AbortController();
    const events: string[] = [];
    const members = [slotMember("a", 5, []), slotMember("b", 5, []), slotMember("slow", 200, [])];
    setTimeout(() => ctrl.abort(), 50);
    for await (const e of runCouncil({ question: "q", members, rounds: 0, timeoutMs: 5000, signal: ctrl.signal })) {
      if ((e.type === "member_start" || e.type === "member_error") && e.memberId === "slow" && e.stage === "answer") events.push(e.type);
    }
    expect(events).toEqual(["member_error"]);
  });
});
