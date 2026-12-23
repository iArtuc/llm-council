import type { CouncilEvent, MemberErrorKind, TimeoutReason } from "@council/engine";

export type PanelState = "queued" | "running" | "done" | "failed";

export interface Panel {
  state: PanelState;
  queuedAtMs: number;
  startMs: number;
  lastChunkMs: number;
  chars: number;
  firstOutputGraceMs: number;
  idleMs: number;
  hardCeilingMs: number;
  errorKind?: MemberErrorKind;
  timeoutReason?: TimeoutReason;
  endMs?: number;
}

export type Panels = Record<string, Panel>;

function blank(): Panel {
  return { state: "queued", queuedAtMs: 0, startMs: 0, lastChunkMs: 0, chars: 0, firstOutputGraceMs: 0, idleMs: 0, hardCeilingMs: 0 };
}

/** Pure reducer: next panel map for one event. Chairman-stage events are ignored
 *  (the chairman is rendered as the streaming verdict, not a member panel). */
export function reducePanels(panels: Panels, e: CouncilEvent, now: number): Panels {
  switch (e.type) {
    case "stage_start": {
      if (!e.members) return panels;
      const next = { ...panels };
      for (const id of e.members) next[id] = { ...blank(), state: "queued", queuedAtMs: now };
      return next;
    }
    case "member_start": {
      if (e.stage === "chairman") return panels;
      const prev = panels[e.memberId] ?? blank();
      return { ...panels, [e.memberId]: {
        ...prev, state: "running", startMs: now, lastChunkMs: 0, chars: 0,
        firstOutputGraceMs: e.firstOutputGraceMs, idleMs: e.idleMs, hardCeilingMs: e.hardCeilingMs,
      } };
    }
    case "member_chunk": {
      if (e.stage === "chairman" || !panels[e.memberId]) return panels;
      const prev = panels[e.memberId];
      return { ...panels, [e.memberId]: { ...prev, chars: prev.chars + e.text.length, lastChunkMs: now } };
    }
    case "member_answer": {
      if (e.stage === "chairman" || !panels[e.memberId]) return panels;
      return { ...panels, [e.memberId]: { ...panels[e.memberId], state: "done", endMs: now } };
    }
    case "member_error": {
      if (e.stage === "chairman" || !panels[e.memberId]) return panels;
      return { ...panels, [e.memberId]: { ...panels[e.memberId], state: "failed", errorKind: e.kind, timeoutReason: e.timeoutReason, endMs: now } };
    }
    default:
      return panels;
  }
}
