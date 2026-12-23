import React, { useState, useRef, useEffect } from "react";
import { render, Box, Text, useApp, useInput, Static } from "ink";
import TextInput from "ink-text-input";
import { buildRoster, doctor, makeRunId, runCouncil, saveRun, summarizeUsage, CouncilEvent } from "@council/engine";
import { readFileSync } from "node:fs";
import { loadLastSession, saveLastSession } from "./tui-session-store.js";
import { CouncilSession } from "./session.js";
import { parseSlash, SlashAction } from "./commands.js";
import { ACCENT, spinnerFrame, type LogEntry, type LogKind } from "./theme.js";
import { Header } from "./components/Header.js";
import { MemberPanel } from "./components/MemberPanel.js";
import { RunProgress } from "./components/RunProgress.js";
import { type Panels, reducePanels } from "./panel-state.js";
import { rankingsLogLine, rankingsLeaderboard, memberPhase, approachingTimeout, runProgress, collapseThink, tailLines } from "./progress.js";
import { Leaderboard } from "./components/Leaderboard.js";
import { VerdictPanel } from "./components/VerdictPanel.js";
import { AnswerPanel } from "./components/AnswerPanel.js";
import { LogLine } from "./components/LogLine.js";
import { Menu } from "./components/Menu.js";
import { StageBar, type BreadcrumbStep } from "./components/StageBar.js";
import { Footer } from "./components/Footer.js";
import { realDeps, resolveWorkspacePolicy } from "../run.js";

const STAGE_TO_STEP: Record<string, BreadcrumbStep> = {
  answer: "gather", rank: "rank", debate: "debate", chairman: "verdict",
};
const STAGE_LABEL: Record<BreadcrumbStep, string> = {
  gather: "gathering answers", rank: "ranking", debate: "debating", verdict: "chairman deciding",
};

function App() {
  const { exit } = useApp();
  const sessionRef = useRef(new CouncilSession({
    runCouncil, buildRoster, doctor, saveRun, readFile: (p) => readFileSync(p, "utf8"),
    now: () => new Date().toISOString(), makeRunId,
    policyGate: async () => {
      const ws = await resolveWorkspacePolicy(realDeps);
      if ("error" in ws) return ws.error;
      return ws.policy ? "Interactive mode is disabled by workspace policy. Use the CLI from this workspace." : null;
    },
  }));
  const session = sessionRef.current;

  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<LogEntry[]>([
    { kind: "system", text: "Council interactive mode. Type a question, or /help." },
  ]);
  const [panels, setPanels] = useState<Panels>({});
  const [verdict, setVerdict] = useState<{ chairmanId: string; sections: any } | null>(null);
  const [verdictStream, setVerdictStream] = useState<{ chairmanId: string; text: string } | null>(null);
  const [leaderboard, setLeaderboard] = useState<any[] | null>(null);
  const [menu, setMenu] = useState<SlashAction | null>(null);
  const [stage, setStage] = useState<{ step: BreadcrumbStep; round?: number } | null>(null);
  const [tick, setTick] = useState(0);
  const [streams, setStreams] = useState<Record<string, { text: string; round?: number }>>({});
  const [runStartMs, setRunStartMs] = useState(0);
  const [stageMembers, setStageMembers] = useState<string[]>([]);
  const [sessionLoaded, setSessionLoaded] = useState(false);

  // Load last session config on mount.
  useEffect(() => {
    (async () => {
      try {
        const saved = await loadLastSession();
        if (saved) {
          if (saved.members) session.setMembers(saved.members);
          if (saved.mode) session.setMode(saved.mode);
          if (saved.effort) session.setEffort(saved.effort);
          if (saved.chairman) session.setChairman(saved.chairman);
          if (saved.rounds !== undefined) session.setRounds(saved.rounds);
        }
      } catch {
        // Silently ignore load failures; use defaults.
      }
      setSessionLoaded(true);
    })();
  }, []);

  // Auto-save config whenever it changes.
  useEffect(() => {
    if (!sessionLoaded) return;
    saveLastSession(session.config).catch(() => {
      // Silently ignore save failures; the session still works.
    });
  }, [session.config.members, session.config.mode, session.config.effort, session.config.chairman, session.config.rounds, sessionLoaded]);

  // Fast tick drives the spinner animation + elapsed timers while a run is in flight.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((n) => n + 1), 80);
    return () => clearInterval(t);
  }, [busy]);

  function addLog(text: string, kind: LogKind = "info", memberId?: string) {
    setLog((l) => [...l, { kind, text, memberId }]);
  }

  function addAnswer(memberId: string, text: string, round?: number) {
    setLog((l) => [...l, { kind: "answer-block", text, memberId, round }]);
  }

  function showHelp() {
    addLog("", "info");
    addLog("Configuration (change before asking):", "help-section");
    addLog("  " + "/members".padEnd(14) + "change who votes (currently: " + session.config.members.join(", ") + ")", "help-command");
    addLog("  " + "/mode".padEnd(14) + "change ask/critique/review/decide", "help-command");
    addLog("  " + "/effort".padEnd(14) + "reasoning effort (currently: " + session.config.effort + ")", "help-command");
    addLog("  " + "/chairman".padEnd(14) + "how chairman decides (currently: " + (typeof session.config.chairman === "string" ? session.config.chairman : session.config.chairman.mode) + ")", "help-command");
    addLog("  " + "/rounds".padEnd(14) + "debate rounds (currently: " + session.config.rounds + ")", "help-command");
    addLog("", "info");
    addLog("Artifacts:", "help-section");
    addLog("  " + "/file".padEnd(14) + "<path> to attach a file for context", "help-command");
    addLog("", "info");
    addLog("Session:", "help-section");
    addLog("  " + "/clear".padEnd(14) + "clear context and answers", "help-command");
    addLog("  " + "/save".padEnd(14) + "enable saving runs (currently: on)", "help-command");
    addLog("  " + "/no-save".padEnd(14) + "disable saving runs", "help-command");
    addLog("  " + "/doctor".padEnd(14) + "check which CLIs are available", "help-command");
    addLog("  " + "/log".padEnd(14) + "open saved run history", "help-command");
    addLog("", "info");
    addLog("Other:", "help-section");
    addLog("  " + "/help".padEnd(14) + "this message", "help-command");
    addLog("  " + "/exit".padEnd(14) + "quit", "help-command");
  }

  useInput((inp, key) => {
    if (key.ctrl && inp === "c") { if (busy) session.abort(); else exit(); return; }
    if (key.escape) {
      if (menu) { setMenu(null); addLog("cancelled", "status"); return; }
      if (busy) { session.abort(); return; }
    }
  });

  async function handleSubmit(value: string) {
    const action = parseSlash(value);
    setInput("");
    if (action) return handleCommand(action);
    if (!value.trim()) return;

    setVerdict(null); setVerdictStream(null); setLeaderboard(null); setPanels({}); setStage(null);
    setStreams({}); setRunStartMs(0); setStageMembers([]);
    addLog(`› ${value}`, "user");
    setBusy(true);
    const pre = await session.precheck();
    if (pre.cancelled) { addLog("cancelled", "status"); setBusy(false); return; }
    if (pre.error) { addLog(`✗ ${pre.error}`, "error"); setBusy(false); return; }
    try {
      for await (const e of session.submit(value, pre.usable)) applyEvent(e);
    } catch (e) {
      addLog(`✗ ${(e as Error).message}`, "error");
    }
    if (session.lastSave?.saved) addLog(`saved: ${session.lastSave.jsonPath}`, "success");
    else if (session.lastSave?.error) addLog(`warning: could not save run: ${session.lastSave.error}`, "warn");
    setBusy(false);
  }

  function applyEvent(e: CouncilEvent) {
    const now = Date.now();
    switch (e.type) {
      case "run_start":
        setRunStartMs(now);
        break;
      case "stage_start":
        setStage({ step: STAGE_TO_STEP[e.stage], round: e.round });
        if (e.members) setStageMembers(e.members);
        setPanels((p) => reducePanels(p, e, now));
        break;
      case "member_start":
        if (e.stage === "chairman") { setVerdictStream({ chairmanId: e.memberId, text: "" }); break; }
        setPanels((p) => reducePanels(p, e, now));
        if (e.stage === "answer" || e.stage === "debate") {
          setStreams((s) => ({ ...s, [e.memberId]: { text: "", round: e.stage === "debate" ? stage?.round : undefined } }));
        }
        break;
      case "member_chunk":
        if (e.stage === "chairman") { setVerdictStream((s) => s ? { ...s, text: s.text + e.text } : s); break; }
        setPanels((p) => reducePanels(p, e, now));
        if (e.stage === "answer" || e.stage === "debate") {
          setStreams((s) => s[e.memberId] ? { ...s, [e.memberId]: { ...s[e.memberId], text: s[e.memberId].text + e.text } } : s);
        }
        break;
      case "member_answer":
        setPanels((p) => reducePanels(p, e, now));
        if (e.stage === "answer") { addAnswer(e.memberId, e.text); setStreams((s) => { const n = { ...s }; delete n[e.memberId]; return n; }); }
        break;
      case "member_error":
        if (e.stage === "chairman") setVerdictStream(null);
        setPanels((p) => reducePanels(p, e, now));
        setStreams((s) => { const n = { ...s }; delete n[e.memberId]; return n; });
        if (e.kind === "cancelled") addLog(`[${e.memberId}] cancelled`, "warn");
        else addLog(`[${e.memberId}] ERROR (${e.kind}${e.timeoutReason ? `/${e.timeoutReason}` : ""}): ${e.message}`, "error");
        break;
      case "rankings":
        setLeaderboard(rankingsLeaderboard(e));
        { const line = rankingsLogLine(e); if (line) addLog(line, "warn"); }
        break;
      case "debate_round":
        for (const [id, text] of Object.entries(e.answers)) addAnswer(id, text, e.round);
        setStreams({});
        break;
      case "chairman_verdict":
        setVerdict({ chairmanId: e.memberId, sections: e.sections ?? { verdict: e.text } });
        setVerdictStream(null);
        break;
      case "done":
        for (const line of summarizeUsage(e.transcript)) addLog(line, "info");
        break;
    }
  }

  async function handleCommand(action: SlashAction) {
    switch (action.kind) {
      case "menu": setMenu(action); return;
      case "file":
        try { session.attachFile(action.path); addLog(`attached ${action.path} for next turn`, "status"); }
        catch (err) { addLog(`✗ ${(err as Error).message}`, "error"); }
        return;
      case "clear": session.clear(); setVerdict(null); setVerdictStream(null); setLeaderboard(null); setPanels({}); setStage(null); setStreams({}); setRunStartMs(0); setStageMembers([]); addLog("context cleared", "status"); return;
      case "save": session.setSave(action.enabled); addLog(`saving ${action.enabled ? "on" : "off"}`, "status"); return;
      case "doctor": {
        const r = await session.precheck();
        if (r.error) addLog(`✗ ${r.error}`, "error");
        else addLog(`✓ usable: ${r.usable.join(", ")}`, "success");
        return;
      }
      case "log": addLog("(see `council log` outside the session for full transcripts)", "info"); return;
      case "help":
        showHelp();
        return;
      case "exit": exit(); return;
      case "unknown": addLog(`unknown command: ${action.input}`, "warn"); return;
    }
  }

  const livePanels = Object.entries(panels);
  const labelWidth = livePanels.reduce((w, [id]) => Math.max(w, id.length), 0);
  const chairmanLabel = session.config.chairman.mode === "voted" ? "voted" : session.config.chairman.id;
  const spin = spinnerFrame(tick);

  return (
    <Box flexDirection="column">
      <Static items={log}>{(entry, i) => entry.kind === "answer-block"
        ? <AnswerPanel key={i} memberId={entry.memberId ?? ""} text={entry.text} round={entry.round} />
        : <LogLine key={i} entry={entry} />
      }</Static>

      <Header mode={session.config.mode} effort={session.config.effort} chairman={chairmanLabel} />

      {stage && (
        <Box marginTop={1}>
          <StageBar current={stage.step} round={stage.round} />
        </Box>
      )}

      {busy && stage && (
        <Box>
          {(() => {
            const r = runProgress(panels, stageMembers, runStartMs, Date.now());
            return <RunProgress done={r.done} total={r.total} elapsedMs={r.elapsedMs} synthesizing={stage.step === "verdict"} />;
          })()}
        </Box>
      )}

      {livePanels.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {livePanels.map(([id, p]) => {
            const now = Date.now();
            let elapsedMs = 0;
            if (p.state === "queued") {
              elapsedMs = p.queuedAtMs ? now - p.queuedAtMs : 0;
            } else if (p.state === "done" || p.state === "failed") {
              elapsedMs = p.endMs && p.startMs ? p.endMs - p.startMs : (p.startMs ? now - p.startMs : 0);
            } else {
              elapsedMs = p.startMs ? now - p.startMs : 0;
            }
            return (
              <MemberPanel key={id} id={id} labelWidth={labelWidth} spinnerFrame={spin}
                phase={memberPhase(p, now)}
                elapsedMs={elapsedMs}
                chars={p.chars}
                sinceChunkMs={p.lastChunkMs ? now - p.lastChunkMs : 0}
                idleMs={p.idleMs}
                approaching={approachingTimeout(p, now)}
                errorKind={p.errorKind}
                timeoutReason={p.timeoutReason} />
            );
          })}
        </Box>
      )}
      {Object.entries(streams).map(([id, s]) => {
        const body = tailLines(collapseThink(s.text).visible.trimEnd(), 12);
        if (!body) return null;
        return <AnswerPanel key={`live-${id}`} memberId={id} text={body} round={s.round} streaming />;
      })}
      {leaderboard && <Box marginTop={1}><Leaderboard entries={leaderboard} /></Box>}
      {verdictStream
        ? <Box marginTop={1}><VerdictPanel chairmanId={verdictStream.chairmanId} streamingText={verdictStream.text} spinnerFrame={spin} /></Box>
        : verdict
          ? <Box marginTop={1}><VerdictPanel chairmanId={verdict.chairmanId} sections={verdict.sections} /></Box>
          : null}

      {menu && menu.kind === "menu" ? (
        <Box marginTop={1}>
          <Menu target={menu.target} session={session}
            cb={{ close: () => setMenu(null), reopen: () => setMenu({ kind: "menu", target: menu.target }), log: addLog }} />
        </Box>
      ) : busy ? (
        <Box marginTop={1}>
          <Text color={ACCENT}>{spin} </Text>
          <Text>{stage ? STAGE_LABEL[stage.step] : "deliberating"}</Text>
          {stage?.step === "debate" && stage.round ? <Text>{` · round ${stage.round}`}</Text> : null}
          {stage?.step === "gather" ? <Text>{` · ${livePanels.length} members`}</Text> : null}
          <Text dimColor>{"   esc cancel"}</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          <Box>
            <Text color={ACCENT}>{"› "}</Text>
            <TextInput value={input} onChange={setInput} onSubmit={handleSubmit} placeholder="ask the council… (/help)" />
          </Box>
          <Footer />
        </Box>
      )}
    </Box>
  );
}

export async function runInteractive(): Promise<void> {
  // Ink's default Ctrl-C exit swallows the key before useInput, so a busy run was never aborted.
  const { waitUntilExit } = render(<App />, { exitOnCtrlC: false });
  // Default SIGTERM/SIGHUP death skips "exit" handlers; exiting explicitly lets spawn.ts kill members.
  process.once("SIGTERM", () => process.exit(143));
  process.once("SIGHUP", () => process.exit(129));
  await waitUntilExit();
}
