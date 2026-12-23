import { describe, it, expect } from "vitest";
import { renderMarkdownToHtml, renderVerdictHtml } from "../public/markdown.js";

describe("renderMarkdownToHtml", () => {
  it("renders bold, italic, and inline code", () => {
    expect(renderMarkdownToHtml("**b**")).toContain("<strong>b</strong>");
    expect(renderMarkdownToHtml("*i*")).toContain("<em>i</em>");
    expect(renderMarkdownToHtml("`c`")).toContain("<code>c</code>");
  });

  it("renders a fenced code block with literal contents (no inline parsing)", () => {
    const html = renderMarkdownToHtml("```\n**no** `nope`\n```");
    expect(html).toContain("<pre");
    expect(html).toContain("**no** `nope`");
    expect(html).not.toContain("<strong>");
  });

  it("renders headers, lists, and blockquotes", () => {
    expect(renderMarkdownToHtml("# Title")).toContain("<h4");
    expect(renderMarkdownToHtml("# Title")).toContain("Title");
    const list = renderMarkdownToHtml("- a\n- b");
    expect(list).toContain("<ul");
    expect(list).toContain("<li>a</li>");
    expect(list).toContain("<li>b</li>");
    expect(renderMarkdownToHtml("> q")).toContain("<blockquote");
  });

  it("HTML-escapes source text to prevent injection", () => {
    const html = renderMarkdownToHtml("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("escapes HTML inside inline formatting", () => {
    const html = renderMarkdownToHtml("**<b>**");
    expect(html).toContain("<strong>&lt;b&gt;</strong>");
  });

  it("handles empty input and an unclosed fence without throwing", () => {
    expect(renderMarkdownToHtml("")).toBe("");
    const html = renderMarkdownToHtml("```\nhalf open");
    expect(html).toContain("half open");
    expect(html).toContain("<pre");
  });
});

describe("renderVerdictHtml", () => {
  it("shows the five decide sections once each, in order", () => {
    const html = renderVerdictHtml({ verdict: "Hold: x", decidingConstraint: "C", evidenceThatWouldChangeIt: "E", contention: "P", dissent: "D" });
    const heads = ["Hold: x", "Deciding constraint", ">C<", "Evidence that would change it", ">E<", "Points of contention", ">P<", "Dissent", ">D<"].map((x) => html.indexOf(x));
    expect(heads.every((p, i) => p >= 0 && (i === 0 || p > heads[i - 1]))).toBe(true);
    expect(html.split("Deciding constraint").length).toBe(2);
  });
  it("adds no section header for a verdict alone", () => {
    expect(renderVerdictHtml({ verdict: "V" })).not.toContain("sec");
  });
});
