import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import Fastify from "fastify";
import {
  ALL_MEMBERS, buildRoster, DEFAULTS, doctor, MAX_ARTIFACT_CHARS,
  MAX_QUESTION_CHARS, MAX_ROUNDS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, MODE_DEFAULT_EFFORT,
  runCouncil, WEB_BODY_LIMIT, EFFORTS,
  memberCatalog, makeRunId, buildRunRecord, saveRun, anyPolicy, checkLocalReadiness, checkOrdinaryMembers,
  type CouncilEvent,
} from "@council/engine";
import { createRunRegistry, START_TOKEN_RE } from "./runs.js";

export interface AppOptions {
  policyHome?: string;
  // Test seams; production uses the engine's own.
  doctor?: typeof doctor;
  readiness?: typeof checkLocalReadiness;
  anyPolicy?: typeof anyPolicy;
  buildRoster?: typeof buildRoster;
  runCouncil?: typeof runCouncil;
  saveRun?: typeof saveRun;
  orphanMs?: number;
  retentionMs?: number;
  heartbeatMs?: number;
  /** An SSE response that has needed drain this long is closed. */
  stallMs?: number;
}

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function buildApp(opts: AppOptions = {}) {
  const doctorFn = opts.doctor ?? doctor;
  const readinessFn = opts.readiness ?? checkLocalReadiness;
  const buildRosterFn = opts.buildRoster ?? buildRoster;
  const runCouncilFn = opts.runCouncil ?? runCouncil;
  const saveRunFn = opts.saveRun ?? saveRun;
  const anyPolicyFn = opts.anyPolicy ?? anyPolicy;
  const registry = createRunRegistry({ orphanMs: opts.orphanMs, retentionMs: opts.retentionMs });
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const PUBLIC = join(__dirname, "..", "public");
  const app = Fastify({ bodyLimit: WEB_BODY_LIMIT });
  // DNS rebinding: a page whose own name resolves to 127.0.0.1 could start and read runs. Only loopback names are served.
  app.addHook("onRequest", async (req, reply) => {
    const name = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
    if (!LOOPBACK_NAMES.has(name)) return reply.code(403).send({ error: "this server only answers on localhost" });
  });

  app.get("/", async (_req, reply) => {
    reply.type("text/html").send(await readFile(join(PUBLIC, "index.html")));
  });
  app.get("/app.js", async (_req, reply) => {
    reply.type("text/javascript").send(await readFile(join(PUBLIC, "app.js")));
  });
  app.get("/markdown.js", async (_req, reply) => {
    reply.type("text/javascript").send(await readFile(join(PUBLIC, "markdown.js")));
  });

  app.get("/usage.js", async (_req, reply) => {
    reply.type("text/javascript").send(await readFile(join(PUBLIC, "usage.js")));
  });

  app.get("/start-view.js", async (_req, reply) => {
    reply.type("text/javascript").send(await readFile(join(PUBLIC, "start-view.js")));
  });

  app.get("/run-lifecycle.js", async (_req, reply) => {
    reply.type("text/javascript").send(await readFile(join(PUBLIC, "run-lifecycle.js")));
  });

  app.get("/members", async () => memberCatalog());

  app.post("/run", async (req, reply) => {
    // A server cannot prove a workspace: any policy on the account refuses every run, before validation.
    if (await anyPolicyFn(opts.policyHome ?? userInfo().homedir)) {
      return reply.code(403).send({ code: "POLICY_REFUSED", error: "POST /run cannot verify workspace identity. Use the CLI from your workspace." });
    }

    const body = (req.body ?? {}) as {
      question?: string; artifact?: string; mode?: string; effort?: string;
      rounds?: unknown; chairman?: string; members?: string[]; timeoutMs?: unknown; startToken?: unknown;
    };
    const { startToken } = body;
    if (startToken !== undefined && (typeof startToken !== "string" || !START_TOKEN_RE.test(startToken))) {
      return reply.code(400).send({ error: "startToken must be 32 lowercase hex characters" });
    }
    const startCancelled = () => typeof startToken === "string" && registry.startCancelled(startToken);
    const cancelledReply = () => reply.code(409).send({ code: "START_CANCELLED", error: "The start was cancelled." });

    // Validate mode.
    const MODES_LIST = ["ask", "critique", "review", "decide"];
    const mode = body.mode ?? "ask";
    if (!MODES_LIST.includes(mode)) return reply.code(400).send({ error: "invalid mode" });

    // Validate artifact.
    const artifact = typeof body.artifact === "string" && body.artifact.trim() ? body.artifact : undefined;
    if (artifact && artifact.length > MAX_ARTIFACT_CHARS) {
      return reply.code(400).send({ error: `artifact too large (${artifact.length} > ${MAX_ARTIFACT_CHARS})` });
    }

    // Validate question.
    const question = typeof body.question === "string" ? body.question : "";
    if (question.length > MAX_QUESTION_CHARS) return reply.code(400).send({ error: `question must be at most ${MAX_QUESTION_CHARS} characters` });

    // Mode-specific requirements.
    if ((mode === "critique" || mode === "review") && !artifact) {
      return reply.code(400).send({ error: `${mode} mode requires an artifact` });
    }
    if ((mode === "ask" || mode === "decide") && !question && !artifact) return reply.code(400).send({ error: "question or artifact required" });

    // Resolve effort (explicit override or mode default).
    const effort = (EFFORTS as readonly string[]).includes(body.effort ?? "") ? (body.effort as any) : MODE_DEFAULT_EFFORT[mode as keyof typeof MODE_DEFAULT_EFFORT];

    // Validate rounds — accept "auto", undefined, or an integer in [0, MAX_ROUNDS].
    let rounds: number | "auto";
    if (body.rounds === "auto" || body.rounds === undefined) {
      rounds = DEFAULTS.rounds;
    } else {
      const n = Number(body.rounds);
      if (!Number.isInteger(n) || n < 0 || isNaN(n)) {
        return reply.code(400).send({ error: `rounds must be "auto" or a non-negative integer, got: ${JSON.stringify(body.rounds)}` });
      }
      if (n > MAX_ROUNDS) {
        return reply.code(400).send({ error: `rounds must be at most ${MAX_ROUNDS}` });
      }
      rounds = n;
    }

    // Validate timeout — accept undefined (use default) or an integer in [MIN, MAX] ms.
    let timeoutMs: number;
    if (body.timeoutMs === undefined || body.timeoutMs === "") {
      timeoutMs = DEFAULTS.timeoutMs;
    } else {
      const t = Number(body.timeoutMs);
      if (!Number.isInteger(t) || t < MIN_TIMEOUT_MS || t > MAX_TIMEOUT_MS) {
        return reply.code(400).send({ error: `timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}, got: ${JSON.stringify(body.timeoutMs)}` });
      }
      timeoutMs = t;
    }

    // Validate and dedupe members.
    if (body.members !== undefined && (!Array.isArray(body.members) || !body.members.every((m) => typeof m === "string"))) {
      return reply.code(400).send({ error: "members must be an array of member ids" });
    }
    const rawMembers: string[] = body.members ?? DEFAULTS.members;
    const seen = new Set<string>();
    const dedupedMembers: string[] = [];
    for (const id of rawMembers) {
      if (!seen.has(id)) {
        seen.add(id);
        dedupedMembers.push(id);
      }
    }
    for (const id of dedupedMembers) {
      if (!ALL_MEMBERS.includes(id)) {
        return reply.code(400).send({ error: `unknown member id: ${JSON.stringify(id)}; valid ids: ${ALL_MEMBERS.join(", ")}` });
      }
    }

    // One member is enough: readiness may leave one, and a lone answer is returned as such.
    if (dedupedMembers.length < 1) {
      return reply.code(400).send({ code: "INVALID_INPUT", error: "select at least 1 member" });
    }

    const cappedMembers = dedupedMembers.slice(0, ALL_MEMBERS.length);

    if (body.chairman !== undefined && body.chairman !== "voted" && !ALL_MEMBERS.includes(body.chairman as string)) {
      return reply.code(400).send({ error: `unknown chairman: ${JSON.stringify(body.chairman)}` });
    }

    if (registry.full()) return reply.code(429).send({ error: "too many active runs, try again shortly" });
    const token = registry.reserve();
    if (!token) return reply.code(429).send({ error: "too many active runs, try again shortly" });
    // A client that leaves before the response aborts the readiness probes. Not `req.raw` 'close': that fires once the body is read.
    const startAbort = new AbortController();
    const onClose = () => { if (!reply.raw.writableEnded) startAbort.abort(); };
    reply.raw.on("close", onClose);
    // 'close' may have fired before the listener existed (during the policy check).
    const gone = () => reply.raw.destroyed || !!req.raw.socket?.destroyed;
    if (gone() || startCancelled()) {
      reply.raw.off("close", onClose);
      registry.release(token);
      return gone() ? reply.code(499).send() : cancelledReply();
    }
    let checked;
    try {
      checked = await checkOrdinaryMembers(cappedMembers, { doctor: (ids, signal) => doctorFn(ids, { signal }), readiness: readinessFn }, startAbort.signal);
    } catch (err) {
      registry.release(token);
      console.error("[council] preflight failed:", err);
      return reply.code(500).send({ error: "Could not start the council." });
    } finally {
      reply.raw.off("close", onClose);
    }
    if (checked.status === "aborted" || startAbort.signal.aborted || gone()) { registry.release(token); return reply.code(499).send(); } // the client is gone
    if (startCancelled()) { registry.release(token); return cancelledReply(); }
    if (checked.status === "config_invalid") {
      registry.release(token);
      return reply.code(500).send({ code: "CONFIG_INVALID", error: checked.message });
    }
    const { usableMembers: usable, skippedMembers } = checked;
    if (usable.length < 1) {
      registry.release(token);
      return reply.code(400).send({
        code: "NO_USABLE_MEMBERS", error: "No usable council members.", skippedMembers,
        doctor: skippedMembers.map((m) => ({ memberId: m.memberId, ok: false, error: m.reason })),
      });
    }

    const run = registry.create(token, startToken as string | undefined);
    const councilRunId = makeRunId(); // the saved record's id, separate from the web run id

    // Drive the engine in the background. Every event is forwarded except the engine `done`,
    // which is held and replaced by the single web `done` committed at the end.
    (async () => {
      let engineDone: Extract<CouncilEvent, { type: "done" }> | undefined;
      try {
        const events = runCouncilFn({
          question,
          mode: mode as any,
          artifact,
          members: buildRosterFn(usable, effort),
          rounds,
          chairman: body.chairman === "voted" ? { mode: "voted" } : { mode: "fixed", id: body.chairman ?? "claude" },
          timeoutMs, singleAnswer: "return",
          runId: councilRunId,
          // pass external signal so Cancel actually aborts member CLIs
          signal: run.abort.signal,
        });
        for await (const e of events) {
          if (e.type === "done") engineDone = e;
          else registry.append(run, e);
        }
      } catch (err) {
        engineDone = undefined; // a throw after a success-shaped done is still a failure
        console.error("[council] engine failed:", err);
      }

      const outcome = engineDone?.transcript.outcome;
      const done: Record<string, unknown> =
        run.reason ? { status: "cancelled", reason: run.reason }
        : engineDone ? (outcome === "cancelled" ? { status: "cancelled", reason: "engine" } : { status: "completed" })
        : { status: "failed" };
      done.transcript = engineDone?.transcript ?? (done.status === "failed" ? {
        runId: councilRunId, question, answers: {}, states: {}, leaderboard: [], debateRounds: [],
        chairmanId: null, verdict: null, errors: [], outcome: "failed", error: "The council engine stopped unexpectedly.",
      } : undefined);
      // Captured once, at commit: only a real completion is saved.
      const save = done.status === "completed" && !run.reason && !run.abort.signal.aborted && !!process.env.COUNCIL_WEB_SAVE;
      registry.commit(run, { type: "done", ...done });
      if (save) {
        try {
          await saveRunFn(buildRunRecord(engineDone!.transcript, {
            timestamp: new Date().toISOString(), mode: mode as any, effort,
            members: usable, artifact, skippedMembers,
          }));
        } catch (err) {
          // Saving must never break the stream, but surface the failure for operators.
          console.error("[council] failed to save run:", err);
        }
      }
    })();

    return { runId: run.id, skippedMembers };
  });

  app.post("/cancel/:runId", async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const res = registry.cancel(runId, "user");
    if (!res) return reply.code(404).send({ error: "unknown run" });
    return reply.code(res.status === "done" ? 200 : 202).send({ ok: true, ...res });
  });

  // Best effort from a client that cancelled before it read the run id.
  app.post("/cancel-start/:startToken", async (req, reply) => {
    const { startToken } = req.params as { startToken: string };
    if (!START_TOKEN_RE.test(startToken)) return reply.code(400).send({ error: "invalid start token" });
    registry.cancelStart(startToken);
    return reply.code(202).send({ ok: true });
  });

  app.get("/events/:runId", (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = registry.get(runId);
    if (!run) return reply.code(404).send({ error: "unknown run" });

    const header = req.headers["last-event-id"];
    if (header !== undefined && !/^(0|[1-9]\d*)$/.test(String(header))) return reply.code(400).send({ error: "invalid Last-Event-ID" });
    const cursor = header === undefined ? 0 : Number(header);
    if (cursor > run.buffer.length) return reply.code(409).send({ error: "Last-Event-ID is ahead of the run" });
    if (cursor === run.doneId) return reply.code(204).send();

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write("retry: 1000\n\n");
    let sub: ReturnType<typeof registry.subscribe> | undefined;
    const sink = (id: number, event: unknown) => {
      const ok = res.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
      if (id === run.doneId) { clearInterval(beat); res.end(); return true; }
      if (!ok) res.once("drain", () => sub?.resume());
      return ok;
    };
    let stalledSince = 0;
    const beat = setInterval(() => {
      if (res.writableEnded) return;
      if (!res.writableNeedDrain) { stalledSince = 0; res.write(": heartbeat\n\n"); return; }
      stalledSince ||= Date.now();
      if (Date.now() - stalledSince >= (opts.stallMs ?? 30_000)) res.destroy(); // 'close' clears the timer and unsubscribes
    }, opts.heartbeatMs ?? 15_000);
    beat.unref();
    res.on("close", () => { clearInterval(beat); sub?.(); });
    sub = registry.subscribe(run, cursor, sink);
  });

  return app;
}
