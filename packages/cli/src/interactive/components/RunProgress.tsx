import React from "react";
import { Box, Text } from "ink";
import { formatElapsed } from "../progress.js";

export function RunProgress({ done, total, elapsedMs, synthesizing }: {
  done: number; total: number; elapsedMs: number; synthesizing?: boolean;
}): JSX.Element {
  return (
    <Box>
      <Text dimColor>
        {synthesizing ? "synthesizing verdict" : `${done}/${total} members`}
        {" · "}{formatElapsed(elapsedMs)}
      </Text>
    </Box>
  );
}
