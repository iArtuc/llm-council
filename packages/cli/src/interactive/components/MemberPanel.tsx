import React from "react";
import { Box, Text } from "ink";
import { STATE_COLOR, STATE_GLYPH, STALL_GLYPH } from "../theme.js";
import { formatElapsed, type Phase } from "../progress.js";

export function MemberPanel({
  id, phase, elapsedMs, chars, sinceChunkMs, idleMs, approaching, errorKind, timeoutReason, labelWidth, spinnerFrame,
}: {
  id: string; phase: Phase; elapsedMs: number; chars: number;
  sinceChunkMs: number; idleMs: number; approaching: boolean;
  errorKind?: string; timeoutReason?: string;
  labelWidth?: number; spinnerFrame?: string;
}): JSX.Element {
  const label = labelWidth ? id.padEnd(labelWidth) : id;
  const spin = spinnerFrame ?? STATE_GLYPH.running;
  const elapsed = formatElapsed(elapsedMs);

  let glyph: string;
  let glyphColor: string;
  let detail: React.ReactNode;
  switch (phase) {
    case "queued":
      glyph = STATE_GLYPH.queued; glyphColor = STATE_COLOR.queued;
      detail = <Text dimColor>queued · {elapsed}</Text>;
      break;
    case "awaiting":
      glyph = spin; glyphColor = STATE_COLOR.running;
      detail = <Text dimColor>waiting for first output · {elapsed}</Text>;
      break;
    case "streaming":
      glyph = spin; glyphColor = STATE_COLOR.running;
      detail = <Text dimColor>streaming · {chars} chars · {elapsed}</Text>;
      break;
    case "stalling":
      glyph = STALL_GLYPH; glyphColor = "yellow";
      detail = <Text color="yellow">no output {formatElapsed(sinceChunkMs)} (idle limit {Math.round(idleMs / 1000)}s)</Text>;
      break;
    case "done":
      glyph = STATE_GLYPH.done; glyphColor = STATE_COLOR.done;
      detail = <Text color={STATE_COLOR.done}>done · {elapsed}</Text>;
      break;
    case "failed":
      glyph = STATE_GLYPH.failed; glyphColor = STATE_COLOR.failed;
      detail = <Text color={STATE_COLOR.failed}>failed{errorKind ? ` · ${errorKind}${timeoutReason ? `/${timeoutReason}` : ""}` : ""}</Text>;
      break;
  }

  return (
    <Box>
      <Text color={approaching && phase !== "stalling" ? "yellow" : glyphColor}>{glyph} </Text>
      <Text>{label}  </Text>
      {detail}
    </Box>
  );
}
