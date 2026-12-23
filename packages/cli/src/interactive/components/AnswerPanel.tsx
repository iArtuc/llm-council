import React from "react";
import { Box, Text } from "ink";
import { ACCENT, memberColor } from "../theme.js";
import { MarkdownText } from "./MarkdownText.js";

export function AnswerPanel({ memberId, text, round, streaming }: {
  memberId: string;
  text: string;
  round?: number;
  streaming?: boolean;
}): JSX.Element {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text>
        <Text color={memberColor(memberId)} bold>{`[${memberId}]`}</Text>
        {round !== undefined ? <Text dimColor>{` · round ${round}`}</Text> : null}
        {streaming ? <Text dimColor>{" · streaming…"}</Text> : null}
      </Text>
      <Box flexDirection="column" borderStyle="round" borderColor={ACCENT} paddingX={1}>
        {streaming ? <Text>{text}</Text> : <MarkdownText text={text} />}
      </Box>
    </Box>
  );
}
