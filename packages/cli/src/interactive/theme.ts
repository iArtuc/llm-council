import type { PanelState } from "./panel-state.js";

/** The one signature accent (claude-code-style warm coral). Change here to
 *  re-skin the whole TUI. Hex; Chalk downsamples to the terminal's color tier. */
export const ACCENT = "#d97757";

export const STATE_COLOR: Record<PanelState, string> = {
  queued: "gray",
  running: "yellow",
  done: "green",
  failed: "red",
};

export type LogKind =
  | "system" | "user" | "answer-header" | "answer" | "answer-block"
  | "status" | "success" | "warn" | "error" | "info"
  | "help-section" | "help-command";

export interface LogEntry { kind: LogKind; text: string; memberId?: string; round?: number }

export interface LogTextStyle { color?: string; dimColor?: boolean; bold?: boolean }

export const LOG_STYLE: Record<LogKind, LogTextStyle> = {
  system: { dimColor: true },
  user: { color: ACCENT, bold: true },
  "answer-header": { bold: true }, // color set per-member at render time
  answer: {},
  "answer-block": {},
  status: { dimColor: true },
  success: { color: "green" },
  warn: { color: "yellow" },
  error: { color: "red" },
  info: { dimColor: true },
  "help-section": { color: ACCENT, bold: true },
  "help-command": { color: "cyan" },
};

/** Small fixed palette for stable per-member coloring. Deterministic. */
export const MEMBER_PALETTE = ["cyan", "magenta", "blue", "green", "yellow", "white"];

export function memberColor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return MEMBER_PALETTE[h % MEMBER_PALETTE.length];
}

/** Braille spinner frames (smooth, monospace-safe, terminal-native). */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Frame for a given tick counter. Pure → deterministic and unit-testable.
 *  Modulo is wrapped to stay safe even for negative input. */
export function spinnerFrame(tick: number): string {
  const n = SPINNER_FRAMES.length;
  return SPINNER_FRAMES[((tick % n) + n) % n];
}

/** Static glyph per terminal state. Running is shown via the live spinner, not this
 *  (this entry is only a fallback when no spinner frame is supplied). */
export const STATE_GLYPH: Record<PanelState, string> = {
  queued: "○",
  running: "●",
  done: "✓",
  failed: "✗",
};

/** Shown when a running member has gone quiet (phase "stalling"). */
export const STALL_GLYPH = "⚠";
