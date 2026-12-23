import React from "react";
import { Text } from "ink";
import { LOG_STYLE, memberColor, type LogEntry } from "../theme.js";

export function LogLine({ entry }: { entry: LogEntry }) {
  const s = LOG_STYLE[entry.kind];
  const color = entry.kind === "answer-header" ? memberColor(entry.memberId ?? "") : s.color;
  return <Text color={color} dimColor={s.dimColor} bold={s.bold}>{entry.text}</Text>;
}
