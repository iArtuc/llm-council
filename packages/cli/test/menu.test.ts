import { describe, it, expect } from "vitest";
import type { CouncilOptions, CouncilEvent } from "@council/engine";
import { CouncilSession, SessionDeps } from "../src/interactive/session.js";
import { buildMenuModel, MenuCallbacks } from "../src/interactive/components/Menu.js";

function makeSession(): CouncilSession {
  const deps: SessionDeps = {
    runCouncil: async function* (_o: CouncilOptions): AsyncIterable<CouncilEvent> {},
    buildRoster: (ids) => ids.map((id) => ({ id, name: id, async *ask() {} })),
    doctor: async (ids) => ids.map((id) => ({ memberId: id, ok: true })),
    saveRun: async (rec) => ({ jsonPath: `/runs/${rec.runId}.json` }),
    readFile: () => "",
    now: () => "2026-06-17T00:00:00.000Z",
    makeRunId: () => "run-x",
  };
  return new CouncilSession(deps);
}

function spyCbs(): MenuCallbacks & { closed: number; reopened: number; logs: string[] } {
  const o = { closed: 0, reopened: 0, logs: [] as string[] };
  return Object.assign(o, {
    close: () => { o.closed++; },
    reopen: () => { o.reopened++; },
    log: (t: string) => { o.logs.push(t); },
  });
}

describe("buildMenuModel", () => {
  it("mode menu applies the choice and closes", () => {
    const s = makeSession(); const cb = spyCbs();
    const m = buildMenuModel("mode", s, cb);
    expect(m.title).toMatch(/mode/i);
    expect(m.items.map((i) => i.value)).toEqual(["ask", "critique", "review", "decide"]);
    m.onSelect("critique");
    expect(s.config.mode).toBe("critique");
    expect(cb.closed).toBe(1);
    expect(cb.logs.join()).toContain("critique");
  });

  it("rounds menu maps 'auto' and numeric values", () => {
    const s = makeSession(); const cb = spyCbs();
    const m = buildMenuModel("rounds", s, cb);
    m.onSelect("auto");
    expect(s.config.rounds).toBe("auto");
    m.onSelect("2");
    expect(s.config.rounds).toBe(2);
  });

  it("chairman menu maps voted vs fixed id", () => {
    const s = makeSession(); const cb = spyCbs();
    const m = buildMenuModel("chairman", s, cb);
    m.onSelect("voted");
    expect(s.config.chairman).toEqual({ mode: "voted" });
    m.onSelect("claude");
    expect(s.config.chairman).toEqual({ mode: "fixed", id: "claude" });
  });

  it("members menu toggles a member and reopens; 'done' closes", () => {
    const s = makeSession(); const cb = spyCbs();
    const before = new Set(s.config.members);
    const m = buildMenuModel("members", s, cb);
    const target = m.items.find((i) => i.value !== "__done__")!.value;
    m.onSelect(target);
    expect(new Set(s.config.members).has(target)).toBe(!before.has(target)); // toggled
    expect(cb.reopened).toBe(1);
    expect(cb.closed).toBe(0);
    m.onSelect("__done__");
    expect(cb.closed).toBe(1);
  });
});
