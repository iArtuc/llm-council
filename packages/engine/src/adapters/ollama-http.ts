import { request, IncomingMessage } from "node:http";
import { isIPv6 } from "node:net";
import { request as httpsRequest } from "node:https";
import { StringDecoder } from "node:string_decoder";
import { CouncilMember, MemberError, MemberId } from "../types.js";
import { OLLAMA_VERIFY_TIMEOUT_MS } from "../config.js";

/** Concurrency group shared by every Ollama-backed member (see CouncilMember.concurrencyGroup):
 *  the engine serializes them within a stage, so two large local models never co-load. */
export const OLLAMA_GROUP = "ollama";

/** Every local member talks to Ollama's HTTP API: no spawn, no `fetch` (so no proxy env), no redirects.
 *  `ollama run` prints the model's reasoning on stdout before the answer; the API keeps it in a separate field.
 *  A local-only workspace pins this loopback endpoint; ordinary runs follow `OLLAMA_HOST` (`parseOllamaCliHost`). */
export interface OllamaEndpoint { host: "127.0.0.1"; port: number }

/** The only models a local-only workspace may run. COUNCIL_LOCAL_MODEL is deliberately never read. */
export const LOCAL_ONLY_MODELS: Record<string, { model: string; name: string; reasoning?: boolean }> = {
  "local-qwen": { model: "qwen3.5:27b", name: "Local Qwen 3.5 27B" },
  "local-deepseek": { model: "deepseek-r1:32b", name: "Local DeepSeek-R1 32B", reasoning: true },
  "local-gemma": { model: "gemma4:26b", name: "Local Gemma 4 26B" },
};

const HOST_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/?$/;

/** `OLLAMA_HOST` as a loopback endpoint. Throws for anything else; the message never echoes the value (it may hold credentials). */
export function parseOllamaHost(v: string | undefined): OllamaEndpoint {
  if (!v) return { host: "127.0.0.1", port: 11434 };
  const m = HOST_RE.exec(v);
  const port = m ? (m[2] === undefined ? 11434 : Number(m[2])) : 0;
  if (!m || port < 1 || port > 65535) {
    throw new Error(`OLLAMA_HOST must be a plain http:// loopback address (127.0.0.1, localhost or [::1]) with an optional port`);
  }
  return { host: "127.0.0.1", port };
}

/** The ordinary (non-private) `OLLAMA_HOST`, mirroring Ollama's own rule; `path` is the base path ("" or "/x"), `url` is for display. */
export interface OllamaCliEndpoint { protocol: "http" | "https"; host: string; port: number; path: string; url: string }

/** `OLLAMA_HOST` as the CLI would read it (envconfig.Host): no scheme is http on 11434, an explicit scheme without a port
 *  is 80/443, a base path is kept (API routes join onto it), a bare IPv6 literal takes the default port, 0.0.0.0 is
 *  loopback. Where Ollama would warn and fall back, this throws naming the setting, never its value (it may hold credentials). */
export function parseOllamaCliHost(v: string | undefined): OllamaCliEndpoint {
  const bad = () => new Error(`OLLAMA_HOST is not a valid Ollama address (use host, host:port, http://host[:port] or https://host[:port])`);
  let protocol: "http" | "https" = "http";
  let rest = (v ?? "").trim();
  let port = 11434;
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(rest);
  if (m) {
    const scheme = m[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") throw bad();
    protocol = scheme;
    port = scheme === "https" ? 443 : 80;
    rest = m[2];
  }
  const slash = rest.indexOf("/");
  const path = slash < 0 ? "" : `/${rest.slice(slash + 1).split(/[?#]/)[0]}`.replace(/\/+$/, "");
  rest = rest.split(/[/?#]/)[0];
  const hp: Array<string | undefined> | null = isIPv6(rest) ? [rest, rest, undefined] : /^(\[[^\]]+\]|[^:[\]@]*)(?::(.*))?$/.exec(rest);
  if (!hp) throw bad();
  if (hp[2] !== undefined) {
    if (!/^\d{1,5}$/.test(hp[2])) throw bad();
    port = Number(hp[2]);
    if (port < 1 || port > 65535) throw bad();
  }
  let host = hp[1]!.replace(/^\[|\]$/g, "");
  if (host === "" || host === "0.0.0.0") host = "127.0.0.1";
  if (host.includes(":") && !isIPv6(host)) throw bad();
  return { protocol, host, port, path, url: `${protocol}://${host.includes(":") ? `[${host}]` : host}:${port}${path}` };
}

type Target = { protocol?: "http" | "https"; host: string; port: number; path?: string };

function open(ep: Target, method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = (ep.protocol === "https" ? httpsRequest : request)({
      host: ep.host, port: ep.port, method, path, agent: false, signal,
      headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {},
    }, resolve);
    req.on("error", reject);
    req.end(payload);
  });
}

async function readText(res: IncomingMessage): Promise<string> {
  const decoder = new StringDecoder("utf8");
  let s = "";
  for await (const c of res) s += decoder.write(c as Buffer);
  return s + decoder.end();
}

/** `reached`: a response status line arrived, so something answered on the endpoint. */
class OllamaHttpError extends Error {
  constructor(msg: string, readonly reached: boolean, readonly status?: number) { super(msg); }
}

async function getJson(ep: Target, method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal, timeout: { signal: AbortSignal; ms: number }, caller?: AbortSignal): Promise<any> {
  let res: IncomingMessage | undefined;
  let text: string;
  try {
    res = await open(ep, method, path, body, signal);
    text = await readText(res);
  } catch (e) {
    if (caller?.aborted) throw new OllamaHttpError("cancelled", false);
    if (timeout.signal.aborted) throw new OllamaHttpError(`${path} timed out after ${timeout.ms / 1000}s`, res !== undefined);
    throw new OllamaHttpError(`${path}: ${(e as Error).message}`, res !== undefined);
  }
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400) throw new OllamaHttpError(`${path} redirected (HTTP ${status}); redirects are not followed`, true, status);
  if (status !== 200) throw new OllamaHttpError(`${path} returned HTTP ${status}`, true, status);
  try { return JSON.parse(text); } catch { throw new OllamaHttpError(`${path} returned invalid JSON`, true, status); }
}

/** What one local member's readiness check found. `cli` is set on the ordinary path only. */
export interface LocalCheck {
  memberId: MemberId; tag: string; private: boolean; endpoint: string;
  cli?: "ok" | "missing"; daemon: "reachable" | "unreachable"; install: "installed" | "missing" | "unknown";
  ready: boolean; reason?: string;
}

/** The one line every surface prints for a check. */
export const localCheckLine = (c: LocalCheck): string => `${c.memberId} ${c.tag} ${c.install}${c.reason ? `: ${c.reason}` : ""}`;

/** One bound for a whole check, so a stalled service can't hang a run before any prompt. */
export function readinessBudget(signal: AbortSignal | undefined, budgetMs: number): { both: AbortSignal; timeout: { signal: AbortSignal; ms: number } } {
  const timeout = { signal: AbortSignal.timeout(budgetMs), ms: budgetMs };
  return { both: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal, timeout };
}

/** Fails loudly when a unit test would reach the default daemon (the owner's real Ollama). */
export function guardRealEndpoint(host: string, port: number): void {
  if (process.env.VITEST && port === 11434 && ["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error("test reached the real Ollama readiness check without a stub endpoint");
  }
}

const hit = (e: unknown) => ({ reached: e instanceof OllamaHttpError && e.reached, msg: (e as Error).message });

/** Ordinary check of the installed models: `models` is undefined when the inventory is unknown. */
export async function fetchInstalledTags(ep: Target, signal: AbortSignal | undefined, budgetMs: number): Promise<{ reached: boolean; models?: Array<{ name?: string; model?: string }>; reason?: string }> {
  const { both, timeout } = readinessBudget(signal, budgetMs);
  try {
    const j = await getJson(ep, "GET", `${ep.path ?? ""}/api/tags`, undefined, both, timeout, signal);
    const entryOk = (m: unknown) => m !== null && typeof m === "object" && typeof (m as { name?: unknown }).name === "string";
    if (!j || !Array.isArray(j.models) || !j.models.every(entryOk)) return { reached: true, reason: "/api/tags returned an unexpected body" };
    return { reached: true, models: j.models };
  } catch (e) { const h = hit(e); return { reached: h.reached, reason: h.msg }; }
}

/** The tag is installed when a listed `name` or `model` equals it; a tag with no `:` after its last `/` (a registry
 *  port is not a tag) also matches `<tag>:latest`. */
export const tagInstalled = (models: Array<{ name?: string; model?: string }>, tag: string): boolean => {
  const untagged = !tag.slice(tag.lastIndexOf("/") + 1).includes(":");
  return models.some((m) => [m.name, m.model].some((n) => n === tag || (untagged && n === `${tag}:latest`)));
};

/** Private path: loopback `/api/status`, then one `/api/show` per distinct pin. Sends no prompt.
 *  `failFast` stops at the first pin that is not ready and returns only the pins checked so far. */
export async function checkPrivateModels(ep: OllamaEndpoint, members: Array<{ memberId: MemberId; tag: string }>, signal: AbortSignal | undefined, budgetMs = OLLAMA_VERIFY_TIMEOUT_MS, failFast = false): Promise<LocalCheck[]> {
  guardRealEndpoint(ep.host, ep.port);
  const { both, timeout } = readinessBudget(signal, budgetMs);
  const endpoint = `http://${ep.host}:${ep.port}`;
  const base = { private: true, endpoint };
  const all = (c: Pick<LocalCheck, "daemon" | "install" | "ready" | "reason">): LocalCheck[] => members.map((m) => ({ memberId: m.memberId, tag: m.tag, ...base, ...c }));
  try {
    const status = await getJson(ep, "GET", "/api/status", undefined, both, timeout, signal);
    if (status?.cloud?.disabled !== true) {
      return all({ daemon: "reachable", install: "unknown", ready: false, reason: "Ollama cloud is not disabled; disable Ollama cloud in the Ollama app or server config" });
    }
  } catch (e) { const h = hit(e); return all({ daemon: h.reached ? "reachable" : "unreachable", install: "unknown", ready: false, reason: h.msg }); }
  const shown = new Map<string, Pick<LocalCheck, "daemon" | "install" | "ready" | "reason">>();
  for (const { tag } of members) {
    if (shown.has(tag)) continue;
    try {
      const j = await getJson(ep, "POST", "/api/show", { model: tag }, both, timeout, signal);
      const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
      if (!isObj(j)) shown.set(tag, { daemon: "reachable", install: "unknown", ready: false, reason: "/api/show returned an unexpected body" });
      else if ("remote_host" in j || "remote_model" in j) shown.set(tag, { daemon: "reachable", install: "installed", ready: false, reason: `model ${tag} is not a local model` });
      else if (!isObj(j.details) && !isObj(j.model_info)) shown.set(tag, { daemon: "reachable", install: "unknown", ready: false, reason: "/api/show returned no model metadata" });
      else shown.set(tag, { daemon: "reachable", install: "installed", ready: true });
    } catch (e) {
      if (e instanceof OllamaHttpError && e.status === 404) shown.set(tag, { daemon: "reachable", install: "missing", ready: false, reason: `model ${tag} is not installed` });
      else shown.set(tag, { daemon: "reachable", install: "unknown", ready: false, reason: hit(e).msg }); // /api/status has answered
    }
    if (failFast && !shown.get(tag)!.ready) break;
  }
  return members.filter((m) => shown.has(m.tag)).map((m) => ({ memberId: m.memberId, tag: m.tag, ...base, ...shown.get(m.tag)! }));
}

/** Throws unless the server has Ollama cloud off and every tag is a local model. Sends no prompt; stops at the first failure. */
export async function verifyLocalOllama(ep: OllamaEndpoint, tags: string[], signal: AbortSignal, timeoutMs = OLLAMA_VERIFY_TIMEOUT_MS): Promise<void> {
  const idOf = (tag: string) => Object.entries(LOCAL_ONLY_MODELS).find(([, v]) => v.model === tag)?.[0] ?? tag;
  const bad = (await checkPrivateModels(ep, tags.map((tag) => ({ memberId: idOf(tag), tag })), signal, timeoutMs, true)).find((c) => !c.ready);
  if (bad) throw new Error(localCheckLine(bad));
}

export function ollamaHttpAdapter(
  id: MemberId, spec: { model: string; name: string; reasoning?: boolean }, endpoint: Target | (() => Target),
): CouncilMember {
  return {
    id,
    name: spec.name,
    reportsSpawn: true,
    concurrencyGroup: OLLAMA_GROUP,
    reasoning: spec.reasoning ?? false,
    async *ask(prompt, signal, opts) {
      if (signal.aborted) throw new MemberError(id, "cancelled", "aborted before start");
      let ep: Target;
      // Resolved per call: a bad OLLAMA_HOST fails this member, never the roster build (web, TUI and eval build rosters too).
      try { ep = typeof endpoint === "function" ? endpoint() : endpoint; } catch (e) { throw new MemberError(id, "exit", (e as Error).message); }
      guardRealEndpoint(ep.host, ep.port);
      opts?.onSpawn?.();
      // Thinking off for ordinary models (qwen3.5 thinks for minutes). A reasoning model ignores `think: false` and inlines
      // <think>, so it asks for thinking explicitly, which Ollama returns in a separate `thinking` field that is never read.
      // `format` takes the full JSON schema, which Ollama enforces.
      const body = {
        model: spec.model, prompt, stream: true, think: !!spec.reasoning,
        ...(opts?.jsonSchema ? { format: opts.jsonSchema } : {}),
      };
      try {
        const res = await open(ep, "POST", `${ep.path ?? ""}/api/generate`, body, signal);
        if (res.statusCode !== 200) {
          throw new MemberError(id, "exit", `ollama returned HTTP ${res.statusCode}`, (await readText(res)).slice(-2000));
        }
        const decoder = new StringDecoder("utf8");
        let buf = "";
        const lines = function* (final: boolean) {
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0 || (final && buf)) {
            const line = nl >= 0 ? buf.slice(0, nl) : buf;
            buf = nl >= 0 ? buf.slice(nl + 1) : "";
            if (line.trim()) yield line;
          }
        };
        let done = false;
        const parse = (line: string): string => {
          let j: any;
          try { j = JSON.parse(line); } catch { throw new MemberError(id, "exit", "ollama sent a malformed line", line.slice(0, 500)); }
          if (j.error) throw new MemberError(id, "exit", `ollama error: ${j.error}`);
          if (j.done === true) {
            done = true;
            if (typeof j.prompt_eval_count === "number" || typeof j.eval_count === "number") {
              opts?.onUsage?.({ ...(typeof j.prompt_eval_count === "number" ? { inputTokens: j.prompt_eval_count } : {}), ...(typeof j.eval_count === "number" ? { outputTokens: j.eval_count } : {}) });
            }
          }
          return typeof j.response === "string" ? j.response : "";
        };
        // Every record is yielded, even with an empty response: a thinking-only record ("" here, its
        // `thinking` text never read) is runMember's heartbeat, so a long think isn't a no-output timeout.
        for await (const c of res) {
          buf += decoder.write(c as Buffer);
          for (const line of lines(false)) yield parse(line);
        }
        buf += decoder.end();
        for (const line of lines(true)) yield parse(line);
        if (!done) throw new MemberError(id, "exit", "ollama stream ended without a done record");
      } catch (e) {
        if (e instanceof MemberError) throw e;
        if (signal.aborted) throw new MemberError(id, "cancelled", "aborted");
        throw new MemberError(id, "exit", `cannot reach Ollama: ${(e as Error).message}`);
      }
    },
  };
}

export function localOnlyRoster(ids: string[], ep: OllamaEndpoint): CouncilMember[] {
  return ids.map((id) => {
    const spec = LOCAL_ONLY_MODELS[id];
    if (!spec) throw new Error(`${id} is not a local-only member`);
    return ollamaHttpAdapter(id, spec, ep);
  });
}
