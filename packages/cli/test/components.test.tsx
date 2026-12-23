import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import React from "react";
import { Leaderboard } from "../src/interactive/components/Leaderboard.js";
import { VerdictPanel } from "../src/interactive/components/VerdictPanel.js";
import { MemberPanel } from "../src/interactive/components/MemberPanel.js";
import { Header } from "../src/interactive/components/Header.js";
import { LogLine } from "../src/interactive/components/LogLine.js";
import { StageBar } from "../src/interactive/components/StageBar.js";
import { Footer } from "../src/interactive/components/Footer.js";
import { MarkdownText } from "../src/interactive/components/MarkdownText.js";
import { AnswerPanel } from "../src/interactive/components/AnswerPanel.js";
import { RunProgress } from "../src/interactive/components/RunProgress.js";

describe("Leaderboard", () => {
  it("renders members in points order with the initial-ranking label", () => {
    const { lastFrame } = render(
      <Leaderboard entries={[
        { memberId: "claude", points: 2.5, firstPlaceVotes: 2 },
        { memberId: "codex", points: 1.0, firstPlaceVotes: 0 },
      ]} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/initial ranking/i);
    expect(frame).toContain("claude");
    expect(frame).toContain("codex");
    expect(frame.indexOf("claude")).toBeLessThan(frame.indexOf("codex"));
  });
});

describe("VerdictPanel", () => {
  it("renders verdict, contention, and dissent sections when present", () => {
    const { lastFrame } = render(
      <VerdictPanel chairmanId="claude" sections={{
        verdict: "Use mergesort.", contention: "stability vs speed", dissent: "qsort is fine",
      }} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("claude");
    expect(frame).toContain("Use mergesort.");
    expect(frame).toContain("stability vs speed");
    expect(frame).toContain("qsort is fine");
  });

  it("renders the decide constraint and evidence between verdict and contention", () => {
    const { lastFrame } = render(
      <VerdictPanel chairmanId="claude" sections={{ verdict: "Hold: VV", decidingConstraint: "CC", evidenceThatWouldChangeIt: "EE", contention: "PP", dissent: "DD" }} />,
    );
    const f = lastFrame() ?? "";
    const p = ["Hold: VV", "Deciding constraint", "CC", "Evidence that would change it", "EE", "Contention", "PP", "Dissent", "DD"].map((x) => f.indexOf(x));
    expect(p.every((v, i) => v >= 0 && (i === 0 || v > p[i - 1]))).toBe(true);
  });

  it("omits contention/dissent when not provided", () => {
    const { lastFrame } = render(
      <VerdictPanel chairmanId="codex" sections={{ verdict: "Yes." }} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Yes.");
    expect(frame).not.toMatch(/contention/i);
    expect(frame).not.toMatch(/dissent/i);
  });

  it("shows the ✦ lead-in and chair attribution", () => {
    const { lastFrame } = render(
      <VerdictPanel chairmanId="claude" sections={{ verdict: "ok" }} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("✦");
    expect(frame).toContain("chair");
    expect(frame).toContain("claude");
  });

  it("renders streaming text and a spinner while the verdict is being written", () => {
    const { lastFrame } = render(
      <VerdictPanel chairmanId="claude" streamingText="Use merge" spinnerFrame="⠹" />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("✦");
    expect(frame).toContain("Use merge");
    expect(frame).toContain("⠹");
    expect(frame).toMatch(/[╭╰─│╮╯]/); // border styling wired
  });
});

describe("MemberPanel", () => {
  const def = { chars: 0, sinceChunkMs: 0, idleMs: 90_000, approaching: false };
  it("awaiting shows the waiting label, spinner, and elapsed", () => {
    const { lastFrame } = render(
      <MemberPanel id="claude" phase="awaiting" elapsedMs={12000} {...def} spinnerFrame="⠙" />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("claude");
    expect(frame).toMatch(/waiting/i);
    expect(frame).toContain("⠙");
    expect(frame).toContain("12s");
  });
  it("streaming shows chars and elapsed", () => {
    const { lastFrame } = render(
      <MemberPanel id="codex" phase="streaming" elapsedMs={3200} chars={142} sinceChunkMs={2000} idleMs={90_000} approaching={false} spinnerFrame="⠹" />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/streaming/i);
    expect(frame).toContain("142");
    expect(frame).toContain("3.2s");
  });
  it("stalling shows the warn glyph, idle seconds and the idle limit", () => {
    const { lastFrame } = render(
      <MemberPanel id="gemini" phase="stalling" elapsedMs={50000} chars={9} sinceChunkMs={41000} idleMs={90_000} approaching />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("⚠");
    expect(frame).toMatch(/no output/i);
    expect(frame).toContain("41s");
    expect(frame).toContain("90"); // idle limit shown
  });
  it("queued shows the ○ glyph and the queue wait", () => {
    const { lastFrame } = render(
      <MemberPanel id="local-qwen" phase="queued" elapsedMs={14000} {...def} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("○");
    expect(frame).toMatch(/queued/i);
    expect(frame).toContain("14s");
  });
  it("done shows ✓; failed shows ✗ with kind and timeoutReason", () => {
    const d = render(<MemberPanel id="a" phase="done" elapsedMs={18000} {...def} />);
    expect(d.lastFrame() ?? "").toContain("✓");
    const f = render(<MemberPanel id="b" phase="failed" elapsedMs={0} {...def} errorKind="timeout" timeoutReason="idle" />);
    const ff = f.lastFrame() ?? "";
    expect(ff).toContain("✗");
    expect(ff).toContain("timeout");
    expect(ff).toContain("idle");
  });
});

describe("Header", () => {
  it("renders the council title and the current config", () => {
    const { lastFrame } = render(<Header mode="critique" effort="high" chairman="voted" />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("council");
    expect(frame).toContain("critique");
    expect(frame).toContain("high");
    expect(frame).toContain("voted");
  });
});

describe("styling smoke", () => {
  it("VerdictPanel renders with border styling", () => {
    const { lastFrame } = render(<VerdictPanel chairmanId="claude" sections={{ verdict: "ok" }} />);
    const frame = lastFrame() ?? "";
    // The border box-drawing characters prove the border is wired
    expect(frame).toMatch(/[╭╰─│╮╯]/);
    expect(frame).toContain("Verdict");
  });
  it("a running MemberPanel renders with state color (spinner present)", () => {
    const { lastFrame } = render(<MemberPanel id="claude" phase="streaming" elapsedMs={1000} chars={5} sinceChunkMs={0} idleMs={90_000} approaching={false} spinnerFrame="⠋" />);
    const frame = lastFrame() ?? "";
    // The spinner character proves state styling is wired
    expect(frame).toContain("⠋");
  });
});

describe("LogLine", () => {
  it("renders the entry text for a plain answer", () => {
    const { lastFrame } = render(<LogLine entry={{ kind: "answer", text: "mergesort" }} />);
    expect(lastFrame() ?? "").toContain("mergesort");
  });
  it("renders a styled user entry", () => {
    const { lastFrame } = render(<LogLine entry={{ kind: "user", text: "› hi" }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("hi");
  });
  it("renders an answer-header with its memberId", () => {
    const { lastFrame } = render(<LogLine entry={{ kind: "answer-header", text: "[claude]", memberId: "claude" }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[claude]");
  });
});

describe("StageBar", () => {
  it("renders all four step labels", () => {
    const { lastFrame } = render(<StageBar current={null} />);
    const frame = lastFrame() ?? "";
    for (const s of ["gather", "rank", "debate", "verdict"]) expect(frame).toContain(s);
  });
  it("renders the current step", () => {
    const { lastFrame } = render(<StageBar current="rank" />);
    expect(lastFrame() ?? "").toContain("rank");
  });
  it("shows the debate round number when debate is active", () => {
    const { lastFrame } = render(<StageBar current="debate" round={2} />);
    expect(lastFrame() ?? "").toContain("2");
  });
});

describe("Footer", () => {
  it("renders the keybinding hints", () => {
    const { lastFrame } = render(<Footer />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("help");
    expect(frame).toContain("esc");
    expect(frame).toContain("quit");
  });
});

describe("MarkdownText", () => {
  it("renders bold and inline code as text content", () => {
    const { lastFrame } = render(
      <MarkdownText text="Use **mergesort** and `qsort`." />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("mergesort");
    expect(frame).toContain("qsort");
  });

  it("renders a bullet list with markers", () => {
    const { lastFrame } = render(
      <MarkdownText text={`- first
- second`} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("•");
    expect(frame).toContain("first");
    expect(frame).toContain("second");
  });

  it("renders a fenced code block in a border and leaves its contents literal", () => {
    const { lastFrame } = render(
      <MarkdownText text={`\`\`\`
**not bold** \`not code\`
\`\`\``} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("**not bold**");
    expect(frame).toContain("`not code`");
  });

  it("renders a header and a blockquote without crashing", () => {
    const { lastFrame } = render(
      <MarkdownText text={`# Title

> a quote`} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Title");
    expect(frame).toContain("a quote");
    expect(frame).toContain("│");
  });

  it("handles an unclosed fence and empty input without crashing", () => {
    const input1 = `\`\`\`
**not closed**`;
    const input2 = "";
    expect(() => render(<MarkdownText text={input1} />)).not.toThrow();
    expect(() => render(<MarkdownText text={input2} />)).not.toThrow();
    const { lastFrame: frame1 } = render(<MarkdownText text={input1} />);
    const { lastFrame: frame2 } = render(<MarkdownText text={input2} />);
    expect(frame1() ?? "").toContain("**not closed**");
    expect(frame2() ?? "").toBeDefined();
  });
});

describe("AnswerPanel", () => {
  it("renders the member header and a markdown body in a border", () => {
    const { lastFrame } = render(
      <AnswerPanel memberId="claude" text={"**Recommend** mergesort"} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[claude]");
    expect(frame).toContain("Recommend");
    expect(frame).toContain("mergesort");
    expect(frame).toMatch(/[╭╰─│╮╯]/);
  });

  it("shows the round suffix for debate revisions", () => {
    const { lastFrame } = render(
      <AnswerPanel memberId="codex" text="revised" round={2} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[codex]");
    expect(frame).toContain("round 2");
  });

  it("omits the round suffix when round is absent", () => {
    const { lastFrame } = render(
      <AnswerPanel memberId="codex" text="x" />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("round");
  });

  it("renders plain (un-parsed) text in streaming mode", () => {
    const { lastFrame } = render(
      <AnswerPanel memberId="claude" text={"**not bold yet** line"} streaming />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[claude]");
    expect(frame).toContain("**not bold yet**"); // literal, not markdown-parsed
  });
});

describe("RunProgress", () => {
  it("shows members done/total and elapsed", () => {
    const { lastFrame } = render(<RunProgress done={2} total={5} elapsedMs={80000} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("2/5");
    expect(frame).toMatch(/members/i);
    expect(frame).toContain("1m20s");
  });
  it("shows a synthesizing label for the chairman stage (no counts)", () => {
    const { lastFrame } = render(<RunProgress done={0} total={0} elapsedMs={5000} synthesizing />);
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/synthesizing verdict/i);
    expect(frame).not.toContain("0/0");
  });
});
