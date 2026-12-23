import React from "react";
import { Box, Text } from "ink";
import { ACCENT } from "../theme.js";

export function Header({ mode, effort, chairman }: { mode: string; effort: string; chairman: string }) {
  return (
    <Box flexDirection="column">
      <Text>
        <Text color={ACCENT} bold>council</Text>
        <Text dimColor>{`   ·   ${mode} · ${effort} · ${chairman}`}</Text>
      </Text>
      <Text dimColor>{"─".repeat(40)}</Text>
    </Box>
  );
}
