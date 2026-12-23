function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function splitFences(text) {
  const segments = [];
  let prose = [];
  let code = [];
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

function inlineHtml(escaped) {
  return escaped.replace(/(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)/g, (tok) => {
    if (tok.startsWith("`")) return `<code>${tok.slice(1, -1)}</code>`;
    if (tok.startsWith("**")) return `<strong>${tok.slice(2, -2)}</strong>`;
    return `<em>${tok.slice(1, -1)}</em>`;
  });
}

function renderBlockHtml(block) {
  const lines = block.split("\n");
  if (lines.length === 1 && /^#{1,6}\s+/.test(lines[0])) {
    return `<h4 class="md-h">${inlineHtml(escapeHtml(lines[0].replace(/^#{1,6}\s+/, "")))}</h4>`;
  }
  if (lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l))) {
    const items = lines.map((l) => {
      const m = l.match(/^\s*([-*]|\d+\.)\s+(.*)$/);
      return `<li>${inlineHtml(escapeHtml(m[2]))}</li>`;
    }).join("");
    return `<ul class="md-list">${items}</ul>`;
  }
  if (lines.every((l) => /^\s*>/.test(l))) {
    const inner = lines.map((l) => inlineHtml(escapeHtml(l.replace(/^\s*>\s?/, "")))).join("<br>");
    return `<blockquote class="md-quote">${inner}</blockquote>`;
  }
  return `<p class="md-p">${inlineHtml(escapeHtml(lines.join(" ")))}</p>`;
}

export function renderMarkdownToHtml(text) {
  if (!text) return "";
  return splitFences(text).map((seg) => {
    if (seg.type === "code") return `<pre class="md-code">${escapeHtml(seg.content)}</pre>`;
    return seg.content.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean).map(renderBlockHtml).join("");
  }).join("");
}

/** The settled verdict card: verdict, then each present section under its header. */
export function renderVerdictHtml(s) {
  const sec = (cls, title, body) => (body ? `<h3 class="sec ${cls}">${title}</h3>` + renderMarkdownToHtml(body) : "");
  return (
    renderMarkdownToHtml(s.verdict) +
    sec("constraint", "Deciding constraint", s.decidingConstraint) +
    sec("evidence", "Evidence that would change it", s.evidenceThatWouldChangeIt) +
    sec("contention", "⚖ Points of contention", s.contention) +
    sec("dissent", "🔥 Dissent", s.dissent)
  );
}
