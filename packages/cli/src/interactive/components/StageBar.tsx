// packages/cli/src/interactive/components/StageBar.tsx
import React from "react";
import { Box, Text } from "ink";
import { ACCENT } from "../theme.js";

export type BreadcrumbStep = "gather" | "rank" | "debate" | "verdict";

const STEPS: BreadcrumbStep[] = ["gather", "rank", "debate", "verdict"];

export function StageBar({ current, round }: { current: BreadcrumbStep | null; round?: number }) {
  return (
    <Box>
      {STEPS.map((step, i) => {
        const active = step === current;
        const label = step === "debate" && active && round ? `debate · ${round}` : step;
        return (
          <Text key={step}>
            {i > 0 ? <Text dimColor>{" ▸ "}</Text> : null}
            {active ? <Text color={ACCENT} bold>{label}</Text> : <Text dimColor>{label}</Text>}
          </Text>
        );
      })}
    </Box>
  );
}
