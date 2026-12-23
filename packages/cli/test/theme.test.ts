import { describe, it, expect } from "vitest";
import { ALL_MEMBERS } from "@council/engine";
import { LOG_STYLE, MEMBER_PALETTE, STATE_COLOR, STATE_GLYPH, SPINNER_FRAMES, spinnerFrame, memberColor, type LogKind } from "../src/interactive/theme.js";

const ALL_LOG_KINDS: LogKind[] = ["system", "user", "answer-header", "answer", "status", "success", "warn", "error", "info"];
const ALL_PANEL_STATES = ["queued", "running", "done", "failed"] as const;

describe("memberColor", () => {
  it("is deterministic for the same id", () => {
    expect(memberColor("claude")).toBe(memberColor("claude"));
    expect(memberColor("local-qwen")).toBe(memberColor("local-qwen"));
  });
  it("always returns a palette member for every roster id", () => {
    for (const id of ALL_MEMBERS) expect(MEMBER_PALETTE).toContain(memberColor(id));
  });
  it("is not a constant function across the roster", () => {
    const colors = new Set(ALL_MEMBERS.map(memberColor));
    expect(colors.size).toBeGreaterThan(1);
  });
});

describe("style maps are exhaustive", () => {
  it("LOG_STYLE has an entry for every LogKind", () => {
    for (const k of ALL_LOG_KINDS) expect(LOG_STYLE[k]).toBeDefined();
  });
  it("STATE_COLOR has an entry for every PanelState", () => {
    for (const s of ALL_PANEL_STATES) expect(STATE_COLOR[s]).toBeDefined();
  });
});

describe("spinnerFrame", () => {
  it("returns a SPINNER_FRAMES member for any tick", () => {
    for (let t = 0; t < 25; t++) expect(SPINNER_FRAMES).toContain(spinnerFrame(t));
  });
  it("cycles through every frame across one full period", () => {
    const seen = new Set(Array.from({ length: SPINNER_FRAMES.length }, (_, t) => spinnerFrame(t)));
    expect(seen.size).toBe(SPINNER_FRAMES.length);
  });
  it("wraps after a full period", () => {
    expect(spinnerFrame(SPINNER_FRAMES.length)).toBe(spinnerFrame(0));
  });
});

describe("STATE_GLYPH", () => {
  it("has an entry for every PanelState", () => {
    for (const s of ALL_PANEL_STATES) expect(STATE_GLYPH[s]).toBeDefined();
  });
});
