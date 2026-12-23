import { renderMarkdownToHtml, renderVerdictHtml } from "./markdown.js";
import { renderUsageHtml, rankingsText, failedText } from "./usage.js";
import { createRunLifecycle } from "./run-lifecycle.js";
import { memberSelectionError, skippedLines, singleAnswerView } from "./start-view.js";

const $ = (id) => document.getElementById(id);
const panels = $("panels");
const memberCards = {};
const memberTimers = {};
const memberChars = {};
const memberRaw = {}; // accumulated raw stream per member (answer stage), for think-collapse
let verdictCard = null; // the live streaming verdict card element

const MODE_DEFAULT_EFFORT = { ask: "medium", critique: "high", review: "medium", decide: "high" };

function clearTimers() {
  for (const k of Object.keys(memberTimers)) { clearInterval(memberTimers[k]); delete memberTimers[k]; }
}
function stopTimer(id) {
  if (memberTimers[id]) { clearInterval(memberTimers[id]); delete memberTimers[id]; }
}
function fmtElapsedMs(ms) {
  const s = Math.floor(ms / 1000);
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m" + String(s % 60).padStart(2, "0") + "s";
}
const fmtMs = (ms) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)}s` : "");

function cardFor(id) {
  if (!memberCards[id]) {
    const el = document.createElement("div");
    el.className = "card";
    el.innerHTML =
      `<div class="card-head"><span class="who">${id}</span><span class="status"></span></div>` +
      `<div class="card-body streaming"></div>` +
      `<details class="debug" hidden><summary>debug</summary><pre class="dbg"></pre></details>`;
    panels.appendChild(el);
    memberCards[id] = el;
  }
  return memberCards[id];
}

function setBadge(id, cls, text, spinning) {
  const span = cardFor(id).querySelector(".status");
  span.className = "status " + cls;
  span.innerHTML = (spinning ? `<span class="spinner"></span>` : "") + text;
}

function startRunning(id) {
  const t0 = Date.now();
  memberChars[id] = memberChars[id] || 0;
  const tick = () => {
    const chars = memberChars[id] || 0;
    const size = chars >= 1000 ? " · ~" + (chars / 1000).toFixed(1) + "k chars" : (chars ? " · ~" + chars + " chars" : "");
    setBadge(id, "running", "running · " + fmtElapsedMs(Date.now() - t0) + size, true);
  };
  tick();
  clearInterval(memberTimers[id]);
  memberTimers[id] = setInterval(tick, 1000);
}

$("loadFile").onclick = () => $("fileInput").click();
$("fileInput").onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = () => { $("artifact").value = r.result; };
  r.readAsText(f);
};
$("mode").onchange = () => { $("effort").value = MODE_DEFAULT_EFFORT[$("mode").value]; };

async function loadMembers() {
  try {
    const res = await fetch("/members");
    const members = await res.json();
    const box = $("members");
    box.innerHTML = "";
    for (const m of members) {
      const label = document.createElement("label");
      label.className = "cb";
      const cb = document.createElement("input");
      cb.type = "checkbox"; cb.value = m.id; cb.checked = true; cb.className = "member-cb";
      label.appendChild(cb);
      label.appendChild(document.createTextNode(" " + m.name));
      box.appendChild(label);
    }
  } catch { /* server falls back to the default roster */ }
}
loadMembers();

const selectedMembers = () => [...document.querySelectorAll(".member-cb:checked")].map((c) => c.value);

const STAGE_LABEL = {
  answer: "Gathering answers", rank: "Ranking", debate: "Debating", chairman: "Chairman deciding",
};
function setStage(stage, round) {
  $("stage").textContent = stage === "debate" && round ? `${STAGE_LABEL[stage]} · round ${round}` : (STAGE_LABEL[stage] || "");
}

function ensureVerdictCard(chairId) {
  if (!verdictCard) {
    verdictCard = document.createElement("div");
    verdictCard.className = "verdict-card";
    verdictCard.innerHTML =
      `<div class="card-head"><span class="who">✦ Verdict</span><span class="status running"><span class="spinner"></span>deciding</span></div>` +
      `<div class="card-body streaming"></div>`;
    $("verdict").appendChild(verdictCard);
  }
  if (chairId) verdictCard.querySelector(".who").textContent = `✦ Verdict — chair: ${chairId}`;
  return verdictCard;
}

/** Pin what was asked at the top of the results, so it stays visible while the
 *  form is collapsed and the council deliberates. Uses textContent (no innerHTML
 *  for user input). */
function showPrompt(question, mode, artifact) {
  const el = $("prompt-echo");
  el.innerHTML = "";
  if (!question && !artifact) return;
  const card = document.createElement("div");
  card.className = "pe-card";
  const label = document.createElement("div");
  label.className = "pe-label";
  label.textContent = mode;
  card.appendChild(label);
  const q = document.createElement("div");
  q.className = question ? "pe-q" : "pe-q pe-meta";
  q.textContent = question || "(reviewing the attached artifact)";
  card.appendChild(q);
  if (artifact) {
    const a = document.createElement("div");
    a.className = "pe-artifact";
    a.textContent = `+ artifact · ${artifact.length.toLocaleString()} chars`;
    card.appendChild(a);
  }
  el.appendChild(card);
}

/** Render the live answer body from accumulated raw text. Completed <think>…</think>
 *  blocks are dropped; an open (unclosed) think block collapses to a dim "reasoning…"
 *  line so the chain-of-thought doesn't flood the card. Plain text (no markdown) while
 *  streaming — the final markdown render happens on member_answer. */
function renderStream(id) {
  const body = cardFor(id).querySelector(".card-body");
  const raw = memberRaw[id] || "";
  let visible = raw.replace(/<think>[\s\S]*?<\/think>/gi, ""); // drop completed blocks
  const open = visible.lastIndexOf("<think>");
  const thinking = open !== -1;
  if (thinking) visible = visible.slice(0, open); // hide the still-open block
  visible = visible.replace(/^\s+/, "");
  body.innerHTML = "";
  if (visible) body.appendChild(document.createTextNode(visible));
  if (thinking) {
    const t = document.createElement("span");
    t.className = "thinking";
    t.textContent = (visible ? "  " : "") + "💭 reasoning…";
    body.appendChild(t);
  }
}

function reset() {
  clearTimers();
  $("prompt-echo").innerHTML = "";
  for (const k of Object.keys(memberRaw)) delete memberRaw[k];
  for (const k of Object.keys(memberChars)) delete memberChars[k];
  for (const k of Object.keys(memberCards)) delete memberCards[k];
  panels.innerHTML = "";
  $("debate").innerHTML = "";
  $("verdict").innerHTML = "";
  $("usage").innerHTML = "";
  $("leaderboard").textContent = "";
  $("stage").textContent = "";
  verdictCard = null;
}

function handle(ev) {
  switch (ev.type) {
    case "stage_start": {
      setStage(ev.stage, ev.round);
      if (ev.members) {
        for (const id of ev.members) {
          if (ev.stage === "answer") { cardFor(id); stopTimer(id); setBadge(id, "queued", "queued"); }
        }
      }
      break;
    }
    case "member_start":
      if (ev.stage === "chairman") { ensureVerdictCard(ev.memberId); break; }
      startRunning(ev.memberId);
      break;
    case "member_chunk": {
      if (ev.stage === "chairman") {
        const body = ensureVerdictCard().querySelector(".card-body");
        body.textContent += ev.text;
        break;
      }
      if (ev.stage !== "answer") break; // debate revisions render on debate_round; ballots are never shown
      memberRaw[ev.memberId] = (memberRaw[ev.memberId] || "") + ev.text;
      memberChars[ev.memberId] = (memberChars[ev.memberId] || 0) + ev.text.length;
      renderStream(ev.memberId); // plain text, with reasoning <think> collapsed
      break;
    }
    case "member_answer": {
      if (ev.stage === "chairman") break;
      stopTimer(ev.memberId); // ranking and debate restart the clock, so every stage must stop it
      setBadge(ev.memberId, "done", "done");
      if (ev.stage !== "answer") break;
      const body = cardFor(ev.memberId).querySelector(".card-body");
      body.classList.remove("streaming");
      body.innerHTML = renderMarkdownToHtml(ev.text); // re-render complete text as markdown
      break;
    }
    case "member_error": {
      if (ev.memberId === "engine") { $("leaderboard").textContent = `Engine error (${ev.kind}): ${ev.message}`; break; }
      if (ev.stage === "chairman" && verdictCard) { verdictCard.remove(); verdictCard = null; }
      const p = cardFor(ev.memberId);
      p.classList.add("err");
      const dur = fmtMs(ev.elapsedMs);
      stopTimer(ev.memberId);
      const kindLabel = ev.timeoutReason ? `${ev.kind}/${ev.timeoutReason}` : ev.kind;
      setBadge(ev.memberId, ev.kind === "cancelled" ? "cancelled" : "failed", dur ? `${kindLabel} · ${dur}` : kindLabel);
      const summary = ev.kind === "timeout"
        ? `Timed out${dur ? ` after ${dur}` : ""} — raise the Timeout and retry.`
        : ev.kind === "cancelled" ? "Cancelled." : `${ev.kind}: ${ev.message}`;
      const body = p.querySelector(".card-body");
      if (!body.textContent.trim()) body.textContent = summary;
      const lines = [`stage:    ${ev.stage}`, `kind:     ${ev.kind}`, `message:  ${ev.message}`];
      if (dur) lines.push(`duration: ${dur}`);
      if (ev.raw && ev.raw.trim()) lines.push("", "stderr:", ev.raw.trim());
      else lines.push("", "(no stderr captured)");
      const dbg = p.querySelector(".debug");
      dbg.hidden = false;
      dbg.querySelector(".dbg").textContent = lines.join("\n");
      break;
    }
    case "rankings":
      $("leaderboard").textContent = rankingsText(ev);
      break;
    case "debate_round": {
      const round = document.createElement("div");
      round.className = "debate-round";
      round.innerHTML = `<div class="round-label">Round ${ev.round} revisions</div>`;
      for (const [id, text] of Object.entries(ev.answers)) {
        const card = document.createElement("div");
        card.className = "card";
        card.innerHTML =
          `<div class="card-head"><span class="who">${id}</span><span class="status done">done</span></div>` +
          `<div class="card-body"></div>`;
        card.querySelector(".card-body").innerHTML = renderMarkdownToHtml(text);
        round.appendChild(card);
      }
      $("debate").appendChild(round);
      break;
    }
    case "chairman_verdict": {
      const card = ensureVerdictCard(ev.memberId);
      const s = ev.sections || { verdict: ev.text };
      const st = card.querySelector(".status");
      st.className = "status done"; st.textContent = "done";
      const body = card.querySelector(".card-body");
      body.classList.remove("streaming");
      body.innerHTML = renderVerdictHtml(s);
      verdictCard = null; // settled; a later run starts a fresh card
      break;
    }
    case "done": {
      // The web done: { status: completed|cancelled|failed, reason?, transcript? }.
      $("stage").textContent = "";
      const cancelled = ev.status === "cancelled";
      for (const id of Object.keys(memberTimers)) {
        setBadge(id, cancelled ? "cancelled" : "abandoned", cancelled ? "cancelled" : "abandoned");
      }
      clearTimers();
      if (cancelled) { $("verdict").innerHTML = ""; verdictCard = null; }
      else if (ev.transcript?.error) $("leaderboard").textContent = failedText(ev.transcript);
      const single = cancelled ? null : singleAnswerView(ev.transcript);
      if (single) {
        // A lone opening answer is not a verdict: relabel its card and leave the verdict area empty.
        const card = cardFor(single.memberId);
        card.querySelector(".who").textContent = single.heading;
        card.querySelector(".card-body").innerHTML = renderMarkdownToHtml(single.text);
        $("verdict").innerHTML = "";
      }
      const usage = renderUsageHtml(ev.transcript); // escapes member ids
      if (usage) $("usage").innerHTML = `<details open><summary>Usage</summary>${usage}</details>`;
      break;
    }
  }
}

let pendingPrompt = null;
let lastPhase = "idle";
const lifecycle = createRunLifecycle({
  fetch: window.fetch.bind(window),
  EventSource,
  setTimeout: window.setTimeout.bind(window),
  clearTimeout: window.clearTimeout.bind(window),
  onEvent: handle,
  // Tracking ended without a server done: stop the clocks, keep the partial results, claim nothing.
  onLocalEnd() {
    $("stage").textContent = "";
    for (const id of Object.keys(memberTimers)) setBadge(id, "abandoned", "unknown");
    clearTimers();
  },
  onState(s) {
    $("run-status").textContent = s.status;
    $("run-error").textContent = s.error;
    // Skipped members: literal text, kept through the run and reconnects; they get no cards.
    const skipBox = $("skipped-members");
    skipBox.hidden = s.skippedMembers.length === 0;
    skipBox.replaceChildren(...skippedLines(s.skippedMembers).map((line) => { const d = document.createElement("div"); d.textContent = line; return d; }));
    $("go").disabled = !s.canConvene;
    $("cancel").disabled = !s.canCancel;
    $("bar").classList.toggle("running", !s.canConvene);
    // The start is confirmed: only now replace the previous result, so a failed start leaves it.
    if (s.phase === "connecting" && lastPhase === "starting" && pendingPrompt) {
      reset();
      showPrompt(...pendingPrompt);
      pendingPrompt = null;
    }
    lastPhase = s.phase;
  },
});

$("go").onclick = () => {
  const mode = $("mode").value;
  const artifact = $("artifact").value.trim();
  if ((mode === "critique" || mode === "review") && !artifact) {
    $("leaderboard").textContent = `${mode} mode requires an artifact`;
    return;
  }
  const members = selectedMembers();
  const memberError = memberSelectionError(members);
  if (memberError) { $("leaderboard").textContent = memberError; return; }
  const tSec = Number($("timeout").value);
  const accepted = lifecycle.submit({
    question: $("q").value,
    artifact: artifact || undefined,
    mode, effort: $("effort").value, rounds: $("rounds").value,
    chairman: $("chairman").value, members,
    ...(Number.isFinite(tSec) && tSec > 0 ? { timeoutMs: Math.round(tSec * 1000) } : {}),
  });
  if (accepted) pendingPrompt = [$("q").value.trim(), mode, artifact];
};

$("cancel").onclick = () => lifecycle.cancel();
