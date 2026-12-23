import React from "react";
import { Box, Text } from "ink";
import { ACCENT } from "../theme.js";

/** Split text into fenced-code vs prose segments. A ```-delimited block becomes a
 *  "code" segment whose contents are exempt from inline parsing. An unclosed fence
 *  treats the remainder as code (graceful). */
function splitFences(text: string): { type: "code" | "prose"; content: string }[] {
  const segments: { type: "code" | "prose"; content: string }[] = [];
  let prose: string[] = [];
  let code: string[] = [];
  let inCode = false;
  const flushProse = () => {
    if (prose.length) { segments.push({ type: "prose", content: prose.join("\n") }); prose = []; }
  };
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      if (!inCode) { flushProse(); inCode = true; code = []; }
      else { segments.push({ type: "code", content: code.join("\n") }); inCode = false; }
      continue;
    }
    if (inCode) code.push(line); else prose.push(line);
  }
  if (inCode) segments.push({ type: "code", content: code.join("\n") });
  flushProse();
  return segments;
}

/** Parse one line of prose text into inline spans: `code`, **bold**, *italic*.
 *  Inline code is matched first in the alternation, so backtick contents are not
 *  re-parsed for bold/italic. */
function inline(text: string, key: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)/g;
  let last = 0;
  let i = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(<Text key={`${key}-t${i++}`}>{text.slice(last, m.index)}</Text>);
    const tok = m[0];
    if (tok.startsWith("`")) nodes.push(<Text key={`${key}-c${i++}`} inverse>{tok.slice(1, -1)}</Text>);
    else if (tok.startsWith("**")) nodes.push(<Text key={`${key}-b${i++}`} bold>{tok.slice(2, -2)}</Text>);
    else nodes.push(<Text key={`${key}-i${i++}`} italic dimColor>{tok.slice(1, -1)}</Text>);
    last = m.index + tok.length;
  }
  if (last < text.length) nodes.push(<Text key={`${key}-t${i++}`}>{text.slice(last)}</Text>);
  return nodes;
}

/** Render one prose block (header / list / blockquote / paragraph). */
function renderBlock(block: string, key: string): React.ReactNode {
  const lines = block.split("\n");
  if (lines.length === 1 && /^#{1,6}\s+/.test(lines[0])) {
    return <Text key={key} bold>{inline(lines[0].replace(/^#{1,6}\s+/, ""), key)}</Text>;
  }
  if (lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l))) {
    return (
      <Box key={key} flexDirection="column">
        {lines.map((l, idx) => {
          const mm = l.match(/^\s*([-*]|\d+\.)\s+(.*)$/)!;
          const marker = /\d/.test(mm[1]) ? mm[1] : "•";
          return <Text key={idx}>{`  ${marker} `}{inline(mm[2], `${key}-${idx}`)}</Text>;
        })}
      </Box>
    );
  }
  if (lines.every((l) => /^\s*>/.test(l))) {
    return (
      <Box key={key} flexDirection="column">
        {lines.map((l, idx) => (
          <Text key={idx} dimColor>{"│ "}{inline(l.replace(/^\s*>\s?/, ""), `${key}-${idx}`)}</Text>
        ))}
      </Box>
    );
  }
  // paragraph: join lines with a space so Ink reflows it to the box width
  return <Text key={key}>{inline(lines.join(" "), key)}</Text>;
}

/** Render markdown as Ink elements. */
export function MarkdownText({ text }: { text: string }): JSX.Element {
  if (!text) {
    return <Box flexDirection="column"><Text></Text></Box>;
  }
  const segments = splitFences(text);
  return (
    <Box flexDirection="column">
      {segments.map((seg, si) =>
        seg.type === "code" ? (
          <Box key={`s${si}`} flexDirection="column" borderStyle="round" borderColor={ACCENT} paddingX={1}>
            {seg.content.split("\n").map((l, li) => <Text key={`code-${li}`}>{l}</Text>)}
          </Box>
        ) : (
          <React.Fragment key={`s${si}`}>
            {seg.content.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean)
              .map((block, bi) => renderBlock(block, `s${si}-b${bi}`))}
          </React.Fragment>
        ),
      )}
    </Box>
  );
}
