import React from "react";
import { Box, Text } from "ink";
import type { LeaderboardEntry } from "@council/engine";
import { ACCENT, memberColor } from "../theme.js";

export function Leaderboard({ entries }: { entries: LeaderboardEntry[] }) {
  const sorted = [...entries].sort((a, b) => b.points - a.points);
  return (
    <Box flexDirection="column">
      <Text color={ACCENT}>Leaderboard <Text dimColor>(initial ranking)</Text></Text>
      {sorted.map((e, i) => (
        <Text key={e.memberId}>
          <Text dimColor>{` ${i + 1}  `}</Text>
          <Text color={memberColor(e.memberId)}>{e.memberId}</Text>
          <Text dimColor>{`  ${e.points.toFixed(2)}`}</Text>
        </Text>
      ))}
    </Box>
  );
}
