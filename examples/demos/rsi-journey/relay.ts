// The one model route of the journey: a local recording relay (live) or a replay of what it recorded.
//
// Every model call of every step goes through this relay, both the agent runs made in this process
// (`runAgent` with the shipped `gatewayModel()` or `AnthropicMessagesProvider` pointed at the relay) and
// the calls of the shipped `omega` CLI in a child process (`--base-url` pointed at the relay). The path
// names the run a call belongs to: `/r/<runKey>/...`.
//
// Live: the relay forwards each call to the endpoint named by the environment (variable NAMES only:
// OMEGA_MODEL_BASE_URL + OMEGA_MODEL_API_KEY, or ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY /
// ANTHROPIC_AUTH_TOKEN). The key is read from the environment when a call is sent and is never printed,
// written or put in argv. Each upstream attempt has a 120 s timeout; a failed attempt (no reply, a
// timeout, HTTP 429 or 5xx) is recorded as a drop and sent again, up to 3 retries. The reply is cut to
// what a replay needs (no reasoning text, provider, response id or cost) and the client gets exactly
// those bytes, so a live run and its replay see the same replies and send the same requests.
//
// Replay: the recorded attempts are served per run and per `requestDigest` (the sha256 of the parts of
// a request that decide its reply), in the order the live run sent them. A replay that sends a request
// the recording does not hold, or ends with a recorded call unused, fails.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { AnthropicMessagesProvider, gatewayModel, type ModelProvider } from "@omega/core";

export type Mode = "live" | "replay";
export type Wire = "anthropic" | "chat-completions";
export const ANTHROPIC_MODEL = "claude-sonnet-5-5";
export const MAX_MODEL_CALLS = 400;
export const ATTEMPT_TIMEOUT_MS = 120_000;
export const MAX_RETRIES = 3;

export interface RouteChoice {
  readonly wire: Wire;
  /** The model id sent on the wire. */
  readonly model: string;
}

/** One upstream attempt. A drop (status 0, or a retried 429/5xx) is never served to the client. */
export interface Attempt {
  readonly requestDigest: string;
  /** How many messages and which tools the request had (no content). */
  readonly request: { readonly path: string; readonly messages: number; readonly tools: readonly string[] };
  readonly status: number;
  /** True when the relay sent this call again instead of passing the attempt on. */
  readonly dropped?: true;
  /** A failed attempt with no reply: how it failed, with no value from the error. */
  readonly outcome?: { readonly error: string };
  readonly contentType?: string;
  /** The reply body as served (stripped), for an attempt that was passed on. */
  readonly body?: string;
}

export interface Fixture {
  readonly description: string;
  readonly wire: Wire;
  readonly model: string;
  readonly capturedAt: string;
  readonly modelCalls: number;
  /** The printed lines of the live run, which a replay must reproduce. */
  readonly lines: readonly string[];
  readonly runs: Record<string, Attempt[]>;
}

const set = (env: NodeJS.ProcessEnv, name: string) => (env[name] ?? "") !== "";

/** The live route from the flags and the environment, or the names of what is missing. */
export function liveRoute(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): RouteChoice | { readonly missing: string } {
  const flag = (name: string) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const wire = (flag("provider") ?? (set(env, "OMEGA_MODEL_BASE_URL") ? "chat-completions" : "anthropic")) as Wire;
  for (const name of ["ANTHROPIC_BASE_URL", "OMEGA_MODEL_BASE_URL"]) {
    if (!set(env, name)) continue;
    let parsed: URL;
    try {
      parsed = new URL(env[name]!);
    } catch {
      return { missing: `a valid URL in ${name}` };
    }
    if (parsed.username !== "" || parsed.password !== "") return { missing: `${name} without user:password in it` };
  }
  if (wire === "chat-completions") {
    const model = flag("model") ?? env.OMEGA_MODEL ?? "";
    const missing = set(env, "OMEGA_MODEL_BASE_URL") ? [] : ["OMEGA_MODEL_BASE_URL"];
    if (model === "") missing.push("OMEGA_MODEL");
    return missing.length > 0 ? { missing: missing.join(", ") } : { wire, model };
  }
  if (wire !== "anthropic") return { missing: `a known --provider (anthropic or chat-completions), not ${wire}` };
  if (!set(env, "ANTHROPIC_BASE_URL")) return { missing: "ANTHROPIC_BASE_URL" };
  if (!set(env, "ANTHROPIC_API_KEY") && !set(env, "ANTHROPIC_AUTH_TOKEN")) return { missing: "ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN" };
  return { wire, model: flag("model") ?? ANTHROPIC_MODEL };
}

// ---- request digest -------------------------------------------------------------------------------

const REASONING_KEYS = new Set(["reasoning", "reasoning_content", "reasoning_details"]);
const REASONING_BLOCKS = new Set(["thinking", "redacted_thinking"]);

/** A copy without model reasoning: no reasoning fields, no thinking blocks. */
export function withoutReasoning(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => !(item !== null && typeof item === "object" && REASONING_BLOCKS.has(String((item as { type?: unknown }).type))))
      .map(withoutReasoning);
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !REASONING_KEYS.has(key)).map(([key, item]) => [key, withoutReasoning(item)]));
}

/** Values Omega makes new on every run, numbered in order of appearance instead (memory ids, run ids). */
const VOLATILE = /\b(mem|run|trace|tool|call|req)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
function numberVolatile(value: unknown, seen: Map<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(VOLATILE, (id, kind: string) => {
      if (!seen.has(id)) seen.set(id, `${kind}_<${seen.size + 1}>`);
      return seen.get(id)!;
    });
  }
  if (Array.isArray(value)) return value.map((item) => numberVolatile(item, seen));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, numberVolatile(item, seen)]));
}

/**
 * What a recording names a request by: `sha256:` and the hex digest of the parts that decide the reply
 * (model, system prompt, messages, tools), without echoed reasoning, and with per-run ids numbered.
 */
export function requestDigest(body: unknown): string {
  const b = (withoutReasoning(body ?? {}) ?? {}) as Record<string, unknown>;
  const canonical = JSON.stringify(numberVolatile({ model: b.model ?? null, system: b.system ?? null, messages: b.messages ?? [], tools: b.tools ?? [] }, new Map()));
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}
const shortDigest = (digest: string) => digest.slice(0, "sha256:".length + 12);

// ---- reply stripping ------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const pick = (from: unknown, keys: readonly string[]): Json => {
  const o = object(from);
  return Object.fromEntries(keys.filter((key) => o[key] !== undefined).map((key) => [key, o[key]]));
};

function stripChat(raw: Json): Json {
  const out: Json = {};
  if (raw.object !== undefined) out.object = raw.object;
  if (Array.isArray(raw.choices)) {
    out.choices = raw.choices.map((choice) => {
      const c = object(choice);
      const part = (p: unknown) => {
        const m = object(p);
        const calls = list(m.tool_calls).map(object).map((call) => ({
          ...pick(call, ["index", "id", "type"]),
          ...(call.function !== undefined ? { function: pick(call.function, ["name", "arguments"]) } : {})
        }));
        return { ...pick(m, ["role", "content", "refusal"]), ...(calls.length > 0 ? { tool_calls: calls } : {}) };
      };
      return {
        index: c.index ?? 0,
        ...(c.delta !== undefined ? { delta: part(c.delta) } : {}),
        ...(c.message !== undefined ? { message: part(c.message) } : {}),
        finish_reason: c.finish_reason ?? null
      };
    });
  }
  if (raw.usage !== null && typeof raw.usage === "object") out.usage = pick(raw.usage, ["prompt_tokens", "completion_tokens", "total_tokens"]);
  return out;
}

function stripAnthropic(raw: unknown): Json {
  const m = pick(raw, ["type", "role", "content", "stop_reason", "usage"]);
  if (Array.isArray(m.content)) {
    m.content = m.content.map(object).flatMap((block) =>
      block.type === "text" ? [pick(block, ["type", "text"])] : block.type === "tool_use" ? [pick(block, ["type", "id", "name", "input"])] : []);
  }
  if (m.usage !== undefined) m.usage = pick(m.usage, ["input_tokens", "output_tokens"]);
  return m;
}

function sseEvents(body: string): { event?: string; data: string }[] {
  const events: { event?: string; data: string }[] = [];
  for (const block of body.replace(/\r\n/g, "\n").split("\n\n")) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length > 0) events.push({ ...(event !== undefined ? { event } : {}), data: data.join("\n") });
  }
  return events;
}

/**
 * The reply as the fixture keeps it and the client gets it: message content, tool calls, finish or stop
 * reason and token counts. Reasoning text, provider metadata, response ids and costs are dropped. An error
 * body keeps only its error message, type and code.
 */
export function stripReply(wire: Wire, status: number, contentType: string, body: string): string {
  if (status !== 200) {
    try {
      const error = object(object(JSON.parse(body)).error);
      return JSON.stringify({ ...(wire === "anthropic" ? { type: "error" } : {}), error: pick(error, ["message", "type", "code"]) });
    } catch {
      return JSON.stringify({ error: { message: `HTTP ${status}` } });
    }
  }
  if (!/^text\/event-stream/.test(contentType)) {
    const parsed = JSON.parse(body) as unknown;
    return JSON.stringify(wire === "anthropic" ? stripAnthropic(parsed) : stripChat(object(parsed)));
  }
  let out = "";
  for (const { event, data } of sseEvents(body)) {
    if (data === "[DONE]") {
      out += "data: [DONE]\n\n";
      continue;
    }
    const e = object(JSON.parse(data));
    if (wire === "chat-completions") {
      out += `data: ${JSON.stringify(stripChat(e))}\n\n`;
      continue;
    }
    const type = String(e.type ?? event);
    if (type === "ping") continue;
    let kept: Json = e;
    if (type === "message_start") kept = { type, message: stripAnthropic(e.message) };
    else if (type === "message_delta") kept = { type, delta: pick(e.delta, ["stop_reason"]), usage: pick(e.usage, ["input_tokens", "output_tokens"]) };
    else if (type === "content_block_start" && /thinking/.test(String(object(e.content_block).type))) continue;
    else if (type === "content_block_delta" && /thinking|signature/.test(String(object(e.delta).type))) continue;
    out += `event: ${type}\ndata: ${JSON.stringify(kept)}\n\n`;
  }
  return out;
}

// ---- the relay ------------------------------------------------------------------------------------

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (text += chunk));
    req.on("end", () => resolve(text));
    req.on("error", reject);
  });
}

/** How an attempt failed before any reply, as a code with no value from the error. */
function failureCode(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  for (let entry = error, depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth++) {
    const own = (entry as { code?: unknown }).code;
    if (typeof own === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(own)) return own;
    entry = (entry as { cause?: unknown }).cause;
  }
  return "fetch_failed";
}

const retryable = (status: number) => status === 0 || status === 408 || status === 409 || status === 429 || status >= 500;

/**
 * What a step is waiting for, with its own counter, for the recording's progress line: e.g. "fit cases",
 * 5 of 8 "answers scored". Set by agent.ts measure() and by steps around a CLI run or a held-out replay.
 */
export interface Work {
  readonly what: string;
  readonly unit: string;
  /** How many the work has in all, when it is known up front (else the line counts without a total). */
  total?: number;
  readonly done: () => number;
  /** relay.calls when the work was set: the line names a case only for a model call made since (a CLI command makes none). */
  readonly callsAtStart?: number;
}

export class ModelRelay {
  calls = 0;
  /** The work a step is waiting for now, if it set one (the progress line prints its counter). */
  work: Work | undefined;
  /** Final replies served per run key: HTTP 200 replies that end an answer (no tool call in them). */
  private readonly finals = new Map<string, number>();
  /** The run key of the latest model call (the recording's progress line names it). */
  lastRunKey = "";
  /** Model requests the relay is answering right now (the recording prints a progress line only while one is open). */
  inFlight = 0;
  /** Upstream attempts the relay sent again (live), or replayed drops (replay). */
  drops = 0;
  /**
   * The live calls being sent again right now, by live call: why the last attempt dropped ("502", or the fetch
   * failure code) and which attempt is under way (n of MAX_RETRIES + 1). The recording's progress line says so.
   */
  private liveCalls = 0;
  readonly retrying = new Map<number, { readonly reason: string; readonly attempt: number; readonly of: number }>();
  readonly choice: RouteChoice;
  /** Problems a step should report (no values from the endpoint). */
  readonly errors: string[] = [];
  /** Live: every attempt per run, each in the place its call was sent. */
  private readonly captured: Record<string, (Attempt[] | undefined)[]> = {};
  private readonly queues: Record<string, Map<string, Attempt[][]>> = {};
  private server: Server | undefined;
  private origin = "";
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(readonly mode: Mode, fixturePath: string, live?: RouteChoice) {
    this.sleep = mode === "live" ? (ms) => new Promise((resolve) => setTimeout(resolve, ms)) : async () => {};
    if (mode === "replay") {
      const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture;
      this.choice = { wire: fixture.wire, model: fixture.model };
      for (const [runKey, attempts] of Object.entries(fixture.runs)) {
        const queues = (this.queues[runKey] = new Map<string, Attempt[][]>());
        // A call is its drops followed by the attempt that was passed on.
        let call: Attempt[] = [];
        for (const attempt of attempts) {
          if (typeof attempt.requestDigest !== "string") throw new Error(`replay: ${fixturePath} has an attempt without requestDigest; capture it again`);
          call.push(attempt);
          if (attempt.dropped === true) continue;
          queues.set(attempt.requestDigest, [...(queues.get(attempt.requestDigest) ?? []), call]);
          call = [];
        }
        if (call.length > 0) queues.set(call[0]!.requestDigest, [...(queues.get(call[0]!.requestDigest) ?? []), call]);
      }
    } else {
      if (live === undefined) throw new Error("a live run needs a model route");
      this.choice = live;
    }
  }

  /** The provider id the agent specs name as their model. */
  get modelId(): string {
    return this.choice.wire === "chat-completions" ? `openai-compatible:${this.choice.model}` : `anthropic:${this.choice.model}`;
  }

  async start(): Promise<void> {
    this.server = createServer({ keepAlive: true, keepAliveTimeout: 600_000 }, (req, res) => {
      this.inFlight += 1;
      this.handle(req, res).finally(() => {
        this.inFlight -= 1;
      }).catch((error: unknown) => {
        this.errors.push(`relay error (${error instanceof Error ? error.name : "unknown"})`);
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: error instanceof Error ? error.message.slice(0, 300) : "demo relay error" } }));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    if (this.server === undefined) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  /** The base URL a client uses for one run: Chat Completions bases end in /v1, Anthropic bases do not. */
  baseUrl(runKey: string): string {
    if (this.origin === "") throw new Error("the relay is not started");
    return `${this.origin}/r/${encodeURIComponent(runKey)}${this.choice.wire === "chat-completions" ? "/v1" : ""}`;
  }

  /**
   * A shipped provider for one run, pointed at the relay. The relay holds the key (live), so the provider
   * gets a placeholder; every host-dependent Anthropic default is off so both modes send the same request.
   */
  provider(runKey: string): ModelProvider {
    if (this.choice.wire === "chat-completions") {
      return gatewayModel({
        id: this.modelId,
        model: this.choice.model,
        env: { OMEGA_MODEL_BASE_URL: this.baseUrl(runKey), OMEGA_MODEL_API_KEY: "relay" }
      });
    }
    return new AnthropicMessagesProvider({
      id: this.modelId,
      model: this.choice.model,
      baseUrl: this.baseUrl(runKey),
      authMode: "apiKey",
      token: () => "relay",
      maxTokens: 1024,
      promptCaching: false,
      serverTools: false,
      contextManagement: false,
      strictTools: false,
      citations: false
    });
  }

  /**
   * The flags that point the shipped `omega` CLI at the relay for one run. The CLI reads the placeholder
   * key from `OMEGA_DEMO_RELAY_KEY`; `cliEnv()` sets it.
   */
  cliFlags(runKey: string): string[] {
    return ["--provider", this.choice.wire, "--provider-id", this.modelId, "--base-url", this.baseUrl(runKey), "--model", this.choice.model, "--api-key-env", "OMEGA_DEMO_RELAY_KEY"];
  }

  /** An environment for an `omega` child process: no model route variables, no key, a throwaway HOME. */
  cliEnv(home: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_DEMO_RELAY_KEY: "relay" };
    for (const name of Object.keys(env)) {
      if (/^(ANTHROPIC_|OPENAI_|GOOGLE_|GEMINI_|OMEGA_MODEL|OMEGA_VERTEX|OMEGA_TRACE_FILE|OTEL_)|_API_KEY$|_TOKEN$/.test(name)) delete env[name];
    }
    return env;
  }

  /** Replay: recorded calls no request has taken. */
  unused(): { readonly runKey: string; readonly digest: string; readonly count: number }[] {
    return Object.entries(this.queues).flatMap(([runKey, queues]) =>
      [...queues].filter(([, calls]) => calls.length > 0).map(([digest, calls]) => ({ runKey, digest, count: calls.length })));
  }

  /** Final replies (answers that ended, with no tool call) served for run keys with this prefix (for example "s3-optimize"). */
  finalsFor(prefix: string): number {
    return [...this.finals].filter(([runKey]) => runKey.startsWith(prefix)).reduce((n, [, count]) => n + count, 0);
  }

  /** Count a served reply that ends an answer: status 200 and no tool call in it (either wire, JSON or a stream). */
  private served(runKey: string, status: number, body: string): void {
    if (status !== 200 || /"tool_calls"\s*:\s*\[\s*\{|"type"\s*:\s*"tool_use"/.test(body)) return;
    this.finals.set(runKey, (this.finals.get(runKey) ?? 0) + 1);
  }

  /** Model calls per run-key prefix (for example "s2-"). */
  callsFor(prefix: string): number {
    return Object.entries(this.mode === "live" ? this.captured : {}).filter(([key]) => key.startsWith(prefix))
      .reduce((n, [, calls]) => n + calls.length, 0);
  }

  save(path: string, lines: readonly string[]): void {
    mkdirSync(dirname(path), { recursive: true });
    const fixture: Fixture = {
      description: "Omega self-improvement journey: the model replies of one live run, cut to what a replay needs",
      wire: this.choice.wire,
      model: this.choice.model,
      capturedAt: new Date().toISOString(),
      modelCalls: this.calls,
      lines,
      runs: Object.fromEntries(Object.entries(this.captured).map(([runKey, calls]) => [runKey, calls.flatMap((call) => call ?? [])]))
    };
    writeFileSync(path, `${JSON.stringify(fixture, null, 1)}\n`);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = await readBody(req);
    const match = /^\/r\/([^/]+)(\/.*)$/.exec(req.url ?? "");
    if (req.method !== "POST" || match === null) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "not_found_error", message: `demo relay: ${req.method} ${req.url}` } }));
      return;
    }
    const runKey = decodeURIComponent(match[1]!);
    const path = match[2]!;
    this.calls += 1;
    this.lastRunKey = runKey;
    if (this.calls > MAX_MODEL_CALLS) {
      this.errors.push(`cost guard: more than ${MAX_MODEL_CALLS} model calls`);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", message: `demo cost guard: ${MAX_MODEL_CALLS} model calls` } }));
      return;
    }
    const body = JSON.parse(text || "{}") as { messages?: unknown[]; tools?: { name?: string; function?: { name?: string } }[] };
    const digest = requestDigest(body);
    const request = { path, messages: body.messages?.length ?? 0, tools: (body.tools ?? []).map((t) => String(t.name ?? t.function?.name)) };

    if (this.mode === "replay") {
      const queue = this.queues[runKey]?.get(digest);
      const call = queue?.shift();
      if (call === undefined) {
        const why = `replay: call ${this.calls} for ${runKey} sends request ${shortDigest(digest)} (${request.messages} messages) ` +
          `${queue === undefined ? "which the live run did not send" : "more times than the live run did"}; the run differs from the live run`;
        this.errors.push(why);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "invalid_request_error", message: why } }));
        return;
      }
      this.drops += call.filter((attempt) => attempt.dropped === true).length;
      const last = call.at(-1)!;
      if (last.dropped === true || last.status === 0) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: `upstream failed (${last.outcome?.error ?? last.status})` } }));
        return;
      }
      res.writeHead(last.status, { "content-type": last.contentType ?? "application/json" });
      res.end(last.body ?? "");
      this.served(runKey, last.status, last.body ?? "");
      return;
    }

    // Live: the call takes its place now, so the order is the order the calls were sent.
    const calls = (this.captured[runKey] ??= []);
    const slot = calls.push(undefined) - 1;
    const live = ++this.liveCalls;
    const attempts: Attempt[] = [];
    const wire = this.choice.wire;
    const upstreamBase = (wire === "chat-completions" ? process.env.OMEGA_MODEL_BASE_URL! : process.env.ANTHROPIC_BASE_URL!).replace(/\/$/, "");
    const upstreamPath = wire === "chat-completions" ? path.replace(/^\/v1(?=\/)/, "") : path;
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const name of ["accept", "anthropic-version", "anthropic-beta"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    for (let attempt = 0; ; attempt++) {
      // The key is read here, in memory only.
      if (wire === "chat-completions") {
        if (set(process.env, "OMEGA_MODEL_API_KEY")) headers.authorization = `Bearer ${process.env.OMEGA_MODEL_API_KEY}`;
      } else if (set(process.env, "ANTHROPIC_AUTH_TOKEN")) headers.authorization = `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`;
      else headers["x-api-key"] = process.env.ANTHROPIC_API_KEY ?? "";
      let status = 0;
      let contentType = "application/json";
      let reply = "";
      let failure: string | undefined;
      try {
        const upstream = await fetch(`${upstreamBase}${upstreamPath}`, { method: "POST", headers, body: text, signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
        contentType = upstream.headers.get("content-type") ?? "application/json";
        reply = await upstream.text();
        status = upstream.status;
      } catch (error) {
        failure = failureCode(error);
      }
      if (retryable(status) && attempt < MAX_RETRIES) {
        attempts.push({ requestDigest: digest, request, status, dropped: true, ...(failure !== undefined ? { outcome: { error: failure } } : {}) });
        this.drops += 1;
        calls[slot] = attempts;
        this.retrying.set(live, { reason: status === 0 ? (failure ?? "fetch_failed") : String(status), attempt: attempt + 2, of: MAX_RETRIES + 1 });
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      this.retrying.delete(live);
      if (status === 0) {
        attempts.push({ requestDigest: digest, request, status: 0, outcome: { error: failure ?? "fetch_failed" } });
        calls[slot] = attempts;
        this.errors.push(`model endpoint: no reply after ${attempt + 1} attempts (${failure})`);
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: `upstream failed (${failure})` } }));
        return;
      }
      let served: string;
      try {
        served = stripReply(wire, status, contentType, reply);
      } catch {
        served = JSON.stringify({ error: { message: "the endpoint's reply could not be read" } });
        status = 502;
        contentType = "application/json";
      }
      if (status !== 200) this.errors.push(`model endpoint returned HTTP ${status}`);
      attempts.push({ requestDigest: digest, request, status, contentType, body: served });
      calls[slot] = attempts;
      res.writeHead(status, { "content-type": contentType });
      res.end(served);
      this.served(runKey, status, served);
      return;
    }
  }
}
