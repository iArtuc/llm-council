// Browser-side run lifecycle: one in-flight run per page, explicit phases, resumable stream.
// DOM-free: fetch, EventSource and timers are injected so Node tests can drive it.
// Phases: idle -> starting -> connecting -> running <-> reconnecting -> terminal.

const START_UNCONFIRMED = "Could not confirm the start. The server may have received it.";
const CANCEL_UNCONFIRMED = "Could not confirm cancellation. Try Cancel again.";
const RUN_GONE = "The run is no longer available. Its outcome is unknown.";
const STREAM_ENDED = "The run connection ended before a result was received.";
const CANCELLED_TEXT = { user: "Run cancelled", orphan: "Run stopped after five minutes without a connection", engine: "Council cancelled the run" };
const START_BUDGET_MS = 30_000;
const CANCEL_BUDGET_MS = 10_000;
const CLOSED = 2; // EventSource.CLOSED

// onLocalEnd (optional) fires when tracking ends without a server done, so the page can settle progress.
export function createRunLifecycle({ fetch, EventSource, setTimeout, clearTimeout, onState, onEvent, onLocalEnd = () => {} }) {
  let phase = "idle";
  let status = "";
  let error = "";
  let attempt = 0; // which submit owns the async continuations
  let runId = null;
  let es = null;
  let lastId = 0;
  let cancelState = "none"; // none | sending | accepted
  let skipped = []; // skipped members of the last accepted start (or of a refused one that reports them)
  let pendingStart = null; // the newest start request: { ctl, token, cancelled }

  const active = () => phase === "starting" || phase === "connecting" || phase === "running" || phase === "reconnecting";
  const view = () => ({
    phase, status, error, skippedMembers: skipped,
    canConvene: phase === "idle" || phase === "terminal",
    canCancel: active() && cancelState === "none",
  });
  const emit = () => onState(view());
  const set = (p, s = "") => { phase = p; status = s; emit(); };

  // fetch with one budget covering the request and the body read; resolves {ok, status, json}.
  async function timed(ms, url, init, onCtl = () => {}) {
    const ctl = new AbortController();
    onCtl(ctl);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { ctl.abort(); reject(new Error("timeout")); }, ms);
    });
    try {
      return await Promise.race([
        (async () => {
          const res = await fetch(url, { ...init, signal: ctl.signal });
          const text = await res.text();
          let json = null;
          try { json = JSON.parse(text); } catch { /* not JSON */ }
          return { ok: res.ok, status: res.status, json };
        })(),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function closeStream() {
    const stream = es;
    es = null;
    stream?.close();
  }

  function terminal(text, err = "") {
    closeStream();
    error = err;
    set("terminal", text);
    onLocalEnd();
  }

  const running = () => {
    if (phase === "connecting" || phase === "reconnecting") set("running", cancelState === "none" ? "" : "Cancelling…");
  };

  function onFrame(m) {
    if (!/^[1-9]\d*$/.test(m.lastEventId)) return terminal("", STREAM_ENDED);
    const id = Number(m.lastEventId);
    if (id <= lastId) return; // already applied
    let ev;
    try { ev = JSON.parse(m.data); } catch { /* fall through */ }
    if (id !== lastId + 1 || !ev || typeof ev !== "object" || Array.isArray(ev) || typeof ev.type !== "string") {
      return terminal("", STREAM_ENDED);
    }
    lastId = id;
    running();
    if (ev.type !== "done") return onEvent(ev);
    closeStream(); // before onEvent, so a throwing renderer cannot leave the stream open
    onEvent(ev);
    const text = ev.status === "cancelled" ? CANCELLED_TEXT[ev.reason] ?? "Run cancelled" : ev.status === "failed" ? "Run failed" : "Run complete";
    error = "";
    set("terminal", text);
  }

  function openStream(my) {
    const stream = new EventSource(`/events/${runId}`);
    es = stream;
    const stale = () => {
      if (my === attempt && es === stream) return false;
      stream.close();
      return true;
    };
    stream.onopen = () => { if (!stale()) running(); };
    stream.onmessage = (m) => { if (!stale()) onFrame(m); };
    stream.onerror = () => {
      if (stale()) return;
      if (stream.readyState === CLOSED) terminal("", STREAM_ENDED);
      else set("reconnecting", "Connection lost. Reconnecting…");
    };
  }

  async function sendCancel(my) {
    cancelState = "sending";
    error = "";
    set(phase, "Cancelling…");
    let r;
    try {
      r = await timed(CANCEL_BUDGET_MS, `/cancel/${runId}`, { method: "POST" });
    } catch {
      if (my !== attempt || phase === "terminal") return;
      cancelState = "none";
      error = CANCEL_UNCONFIRMED;
      return set(phase, "");
    }
    if (my !== attempt || phase === "terminal") return; // a done already applied wins
    if (r.status === 404) return terminal("", RUN_GONE);
    if (r.ok) { cancelState = "accepted"; return emit(); }
    cancelState = "none";
    error = CANCEL_UNCONFIRMED;
    set(phase, "");
  }

  async function start(my, body) {
    const fail = (message) => { cancelState = "none"; error = message; set("idle"); };
    // The token lets Cancel stop a run whose id never arrives (the aborted fetch drops the body).
    // getRandomValues, not randomUUID: the latter is missing outside secure contexts.
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const req = { ctl: null, token, cancelled: false };
    pendingStart = req;
    let r;
    try {
      r = await timed(START_BUDGET_MS, "/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, startToken: token }) }, (ctl) => { req.ctl = ctl; });
    } catch {
      if (my === attempt && !req.cancelled) fail(START_UNCONFIRMED);
      return;
    }
    if (req.cancelled) {
      // Cancelled before the answer: never track the run, but stop one the server started anyway.
      if (typeof r.json?.runId === "string") fetch(`/cancel/${r.json.runId}`, { method: "POST" }).catch(() => {});
      return;
    }
    if (my !== attempt) return;
    if (!r.ok) {
      if (Array.isArray(r.json?.skippedMembers)) skipped = r.json.skippedMembers;
      return fail(typeof r.json?.error === "string" ? r.json.error : `HTTP ${r.status}`);
    }
    if (typeof r.json?.runId !== "string") return fail(START_UNCONFIRMED);
    runId = r.json.runId;
    skipped = Array.isArray(r.json.skippedMembers) ? r.json.skippedMembers : [];
    set("connecting", "Connecting…");
    openStream(my);
  }

  return {
    /** Returns true when the submit was accepted (phase idle or terminal). */
    submit(body) {
      if (phase !== "idle" && phase !== "terminal") return false;
      const my = ++attempt;
      closeStream();
      runId = null; lastId = 0; cancelState = "none"; error = "";
      set("starting", "Starting…");
      start(my, body);
      return true;
    },
    cancel() {
      if (!active() || cancelState !== "none") return;
      if (phase === "starting") {
        const req = pendingStart;
        req.cancelled = true;
        req.ctl?.abort();
        fetch(`/cancel-start/${req.token}`, { method: "POST" }).catch(() => {});
        error = "";
        return set("idle", "Start request cancelled.");
      }
      sendCancel(attempt);
    },
    get state() { return view(); },
  };
}
