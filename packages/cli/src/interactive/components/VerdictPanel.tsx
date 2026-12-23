import React from "react";
import { Box, Text } from "ink";
import type { VerdictSections } from "@council/engine";
import { ACCENT } from "../theme.js";
import { MarkdownText } from "./MarkdownText.js";

export function VerdictPanel({
  chairmanId,
  sections,
  streamingText,
  spinnerFrame,
}: {
  chairmanId: string;
  sections?: VerdictSections;
  streamingText?: string;
  spinnerFrame?: string;
}) {
  const streaming = sections === undefined;

  return (
    <Box flexDirection="column">
      <Text>
        <Text color={ACCENT} bold>✦ Verdict</Text>
        <Text dimColor> · chair {chairmanId}</Text>
        {streaming && spinnerFrame ? <Text color={ACCENT}>{` ${spinnerFrame}`}</Text> : null}
      </Text>
      <Box flexDirection="column" borderStyle="round" borderColor={ACCENT} paddingX={1}>
        {streaming ? (
          <Text>{streamingText ?? ""}</Text>
        ) : (
          <>
            <MarkdownText text={sections!.verdict} />
            {sections!.decidingConstraint ? (
              <Box flexDirection="column" marginTop={1}>
                <Text color="cyan" bold>Deciding constraint</Text>
                <MarkdownText text={sections!.decidingConstraint} />
              </Box>
            ) : null}
            {sections!.evidenceThatWouldChangeIt ? (
              <Box flexDirection="column" marginTop={1}>
                <Text color="cyan" bold>Evidence that would change it</Text>
                <MarkdownText text={sections!.evidenceThatWouldChangeIt} />
              </Box>
            ) : null}
            {sections!.contention ? (
              <Box flexDirection="column" marginTop={1}>
                <Text color="yellow" bold>⚖ Contention</Text>
                <MarkdownText text={sections!.contention} />
              </Box>
            ) : null}
            {sections!.dissent ? (
              <Box flexDirection="column" marginTop={1}>
                <Text color="red" bold>🔥 Dissent</Text>
                <MarkdownText text={sections!.dissent} />
              </Box>
            ) : null}
          </>
        )}
      </Box>
    </Box>
  );
}
