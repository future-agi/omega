// RSI product demo, part b: `omega optimize` keeps the best instructions only when they clear a bar.
//
// The demo drives the shipped `omega` CLI (packages/cli/dist/index.js) on a scratch copy of ./project:
//   1. run 1: score three instruction versions; none clears the bar, so the current version stays (exit 1);
//   2. run 2: add a fourth version; it clears the bar and is selected (exit 0);
//   3. check the selected spec with `omega eval`, and keep it only when its score clears the bar (>=).
// Each step prints one plain line.
//
//   node --import tsx examples/demos/rsi-b/demo.ts --live     # real model, records fixtures/live-run.json
//   node --import tsx examples/demos/rsi-b/demo.ts --replay   # no network: serves the recorded replies
//
// --live picks the model from the environment (variable NAMES only; values are never read into output):
//   chat-completions  OMEGA_MODEL_BASE_URL, OMEGA_MODEL, optional OMEGA_MODEL_API_KEY (any OpenAI-compatible
//                     endpoint; leave the key unset when a relay adds auth)
//   anthropic         ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, optional OMEGA_DEMO_MODEL (default claude-sonnet-5-5)
// chat-completions is used when its two variables are set, else anthropic; `--provider <kind>` forces one.
//
// Every model call goes through a small local relay. Live, it forwards the call to the endpoint, counts
// it, stops at 300 calls, and passes the reply to omega unchanged. It forwards the auth header in memory
// only: no key is printed, written or put in argv. `omega` itself reads the key from the variable named
// by --api-key-env. The fixture keeps only what replay needs from each reply (see stripReply): no
// reasoning text, provider name, response id or cost. --replay serves those stripped replies to the same
// commands, matched by request content: each exchange names its request by `requestDigest` (see there).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const PROJECT = join(HERE, "project");
export const FIXTURE = join(HERE, "fixtures", "live-run.json");
export const OMEGA_CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));

export const BAR = 0.9;
export const REPEATS = 2;
export const MAX_MODEL_CALLS = 300;
/** The call counter shown while a command runs moves only when the count reaches a multiple of this. */
export const PROGRESS_EVERY = 20;
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";
const REPLAY_KEY_ENV = "OMEGA_DEMO_REPLAY_KEY";

export type Mode = "live" | "replay";
export type ProviderKind = "anthropic" | "chat-completions";

/** How omega reaches the model. Holds variable names and ids, never a key. */
export interface Route {
  readonly kind: ProviderKind;
  /** The model id sent on the wire. */
  readonly wireModel: string;
  /** The provider id omega registers; every candidate's `model` is set to it. */
  readonly providerId: string;
  /** The variable omega reads the key from (`--api-key-env`). */
  readonly keyEnv: string;
  /** Live only: the endpoint the relay forwards to. */
  readonly upstream?: string;
}

export interface Step {
  readonly id: string;
  readonly ok: boolean;
  readonly line: string;
  readonly data: Record<string, unknown>;
}

export interface DemoResult {
  readonly mode: Mode;
  readonly steps: Step[];
  readonly modelCalls: number;
  readonly exitCode: number;
}

/** One recorded model call: the request omega sent and the reply body, cut to what replay needs. */
export interface Exchange {
  readonly step: string;
  /** `sha256:<64 hex>` of the request's reply-deciding content (see `requestDigest`). */
  readonly requestDigest: string;
  readonly request: { readonly method: string; readonly path: string; readonly body: unknown };
  readonly response: { readonly status: number; readonly contentType: string; readonly body: string };
}

export interface Fixture {
  readonly description: string;
  readonly provider: ProviderKind;
  readonly model: string;
  readonly providerId: string;
  readonly recordedAt: string;
  readonly exchanges: Exchange[];
}

interface CommandRun {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const set = (name: string): boolean => (process.env[name] ?? "") !== "";

/** The live route from the environment, or the names of what is missing. */
export function liveRoute(forced: ProviderKind | undefined): Route | { missing: string } {
  const anthropicReady = set("ANTHROPIC_BASE_URL") && set("ANTHROPIC_API_KEY");
  const chatReady = set("OMEGA_MODEL_BASE_URL") && set("OMEGA_MODEL");
  const kind = forced ?? (chatReady ? "chat-completions" : anthropicReady ? "anthropic" : undefined);
  for (const name of ["ANTHROPIC_BASE_URL", "OMEGA_MODEL_BASE_URL"]) {
    const value = process.env[name];
    if (value === undefined || value === "") continue;
    let parsed: URL | undefined;
    try {
      parsed = new URL(value);
    } catch {
      return { missing: `a valid URL in ${name}` };
    }
    if (parsed.username !== "" || parsed.password !== "") return { missing: `${name} without user:password in it (put the key in its variable)` };
  }
  if (kind === "anthropic" && anthropicReady) {
    const wireModel = process.env.OMEGA_DEMO_MODEL || DEFAULT_ANTHROPIC_MODEL;
    return { kind, wireModel, providerId: `anthropic:${wireModel}`, keyEnv: "ANTHROPIC_API_KEY", upstream: process.env.ANTHROPIC_BASE_URL! };
  }
  if (kind === "chat-completions" && chatReady) {
    const wireModel = process.env.OMEGA_MODEL!;
    return { kind, wireModel, providerId: `openai-compatible:${wireModel}`, keyEnv: "OMEGA_MODEL_API_KEY", upstream: process.env.OMEGA_MODEL_BASE_URL! };
  }
  const need: Record<ProviderKind, string> = {
    anthropic: "ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY",
    "chat-completions": "OMEGA_MODEL_BASE_URL and OMEGA_MODEL (and OMEGA_MODEL_API_KEY unless a relay adds auth)"
  };
  return { missing: kind !== undefined ? need[kind] : `${need["chat-completions"]}, or ${need.anthropic}` };
}

const REASONING_KEYS = new Set(["reasoning", "reasoning_content", "reasoning_details"]);
const REASONING_BLOCKS = new Set(["thinking", "redacted_thinking"]);

/** A copy without model reasoning: no reasoning fields, no thinking blocks. Used on stored request bodies. */
export function withoutReasoning(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => !(item !== null && typeof item === "object" && REASONING_BLOCKS.has(String((item as { type?: unknown }).type))))
      .map(withoutReasoning);
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !REASONING_KEYS.has(key)).map(([key, item]) => [key, withoutReasoning(item)]));
}

/**
 * A memory id as omega's `remember` tool returns it: `mem_` and a random UUID (createId("mem") in
 * packages/core/src/id.ts), new on every run. It reaches the model only inside that tool's result.
 */
const MEMORY_ID = /\bmem_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;

/** A copy of a tool result with every string's memory ids numbered in order of appearance in the request. */
function numberMemoryIds(value: unknown, seen: Map<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(MEMORY_ID, (id) => {
      if (!seen.has(id)) seen.set(id, `mem_<${seen.size + 1}>`);
      return seen.get(id)!;
    });
  }
  if (Array.isArray(value)) return value.map((item) => numberMemoryIds(item, seen));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, numberMemoryIds(item, seen)]));
}

/**
 * The messages as they decide the reply, the same on every run: tool results (a chat-completions `tool`
 * message, an Anthropic `tool_result` block) have their memory ids numbered, and nothing else changes.
 */
function stableMessages(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  const seen = new Map<string, string>();
  return messages.map((message: unknown) => {
    if (message === null || typeof message !== "object") return message;
    const m = message as Record<string, unknown>;
    if (m.role === "tool") return { ...m, content: numberMemoryIds(m.content, seen) };
    if (!Array.isArray(m.content)) return m;
    return {
      ...m,
      content: m.content.map((block: unknown) =>
        (block as { type?: unknown } | null)?.type === "tool_result" ? numberMemoryIds(block, seen) : block
      )
    };
  });
}

/**
 * What a recording names a request by: `sha256:` and the hex sha256 of the parts that decide the reply
 * (model, system prompt, messages, tools). Two things are left out of it. Reasoning echoed back in a later
 * turn, because the fixture does not keep it. And the one value omega makes new on every run: the memory
 * id in a `remember` tool result, which is numbered (`mem_<1>`) instead. Everything else counts, so a reply
 * is only ever served to the request it was recorded for.
 */
export function requestDigest(body: unknown): string {
  const b = (withoutReasoning(body ?? {}) ?? {}) as Record<string, unknown>;
  const canonical = JSON.stringify({ model: b.model, system: b.system, messages: stableMessages(b.messages), tools: b.tools });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

/** A digest short enough for a message: `sha256:` and its first 12 hex digits. */
const shortDigest = (digest: string): string => digest.slice(0, "sha256:".length + 12);

/**
 * Reads a fixture. An exchange from an older fixture names its request by `key` (16 hex digits of a digest
 * that counted the memory id); it gets its `requestDigest` from its stored request body instead.
 */
export function readFixture(path: string): Fixture {
  type Stored = Omit<Exchange, "requestDigest"> & { readonly requestDigest?: string; readonly key?: string };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Omit<Fixture, "exchanges"> & { exchanges: Stored[] };
  const exchanges = raw.exchanges.map(({ key: _legacy, requestDigest: digest, ...exchange }): Exchange => ({
    ...exchange,
    requestDigest: digest ?? requestDigest(exchange.request.body)
  }));
  return { ...raw, exchanges };
}

/**
 * The recorded replies, one queue per request digest, in the order the live run sent the requests. Copies
 * of one request get that request's replies in order; different requests can come in any order. A reply is
 * only served to its own digest.
 */
export class ReplayQueues {
  private readonly queues = new Map<string, Exchange[]>();
  private readonly served = new Map<string, number>();
  private calls = 0;

  constructor(exchanges: readonly Exchange[]) {
    for (const exchange of exchanges) {
      const queue = this.queues.get(exchange.requestDigest);
      if (queue === undefined) this.queues.set(exchange.requestDigest, [exchange]);
      else queue.push(exchange);
    }
  }

  /** The next recorded reply for `digest`, or why there is none. */
  take(digest: string): Exchange | { readonly missing: string } {
    this.calls += 1;
    const queue = this.queues.get(digest);
    const next = queue?.shift();
    if (next !== undefined) {
      this.served.set(digest, (this.served.get(digest) ?? 0) + 1);
      return next;
    }
    if (queue === undefined) return { missing: `call ${this.calls} sends request ${shortDigest(digest)}, which the recording does not hold` };
    const held = this.served.get(digest) ?? 0;
    return { missing: `call ${this.calls} is copy ${held + 1} of request ${shortDigest(digest)}, but the recording holds ${held}` };
  }

  /** Recorded replies no call has taken, per request digest. */
  unused(): { readonly digest: string; readonly count: number }[] {
    return [...this.queues].filter(([, queue]) => queue.length > 0).map(([digest, queue]) => ({ digest, count: queue.length }));
  }
}

const pick = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (value === null || typeof value !== "object") return out;
  for (const key of keys) if (key in value) out[key] = (value as Record<string, unknown>)[key];
  return out;
};

/** What stands in for reasoning text in the fixture, so omega still sees that the model reasoned. */
export const REASONING_PLACEHOLDER = "[omitted]";

const hasReasoning = (part: unknown): boolean => {
  if (part === null || typeof part !== "object") return false;
  const p = part as Record<string, unknown>;
  return (
    (typeof p.reasoning === "string" && p.reasoning.trim() !== "") ||
    (typeof p.reasoning_content === "string" && p.reasoning_content.trim() !== "") ||
    (Array.isArray(p.reasoning_details) && p.reasoning_details.length > 0)
  );
};

/** A delta or message cut to its answer: content, refusal, tool calls, and a placeholder where reasoning was. */
const answerPart = (part: unknown): Record<string, unknown> => ({
  ...pick(part, ["role", "content", "refusal", "tool_calls"]),
  ...(hasReasoning(part) ? { reasoning: REASONING_PLACEHOLDER } : {})
});

/** One OpenAI-compatible reply object (a stream chunk or a whole body), cut to what omega reads. */
function stripChatObject(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(raw.choices)) {
    out.choices = raw.choices.map((choice: unknown) => {
      const c = (choice ?? {}) as Record<string, unknown>;
      return {
        index: c.index ?? 0,
        ...(c.delta !== undefined ? { delta: answerPart(c.delta) } : {}),
        ...(c.message !== undefined ? { message: answerPart(c.message) } : {}),
        finish_reason: c.finish_reason ?? null
      };
    });
  }
  if (raw.usage !== null && typeof raw.usage === "object") out.usage = pick(raw.usage, ["prompt_tokens", "completion_tokens", "total_tokens"]);
  return out;
}

/** One Anthropic stream event or message, cut to what omega reads: content, tool use, stop reason, tokens. */
function stripAnthropicMessage(raw: unknown): Record<string, unknown> {
  const m = pick(raw, ["type", "role", "model", "content", "stop_reason", "stop_sequence", "usage"]);
  if (Array.isArray(m.content)) {
    m.content = m.content
      .filter((block: unknown) => (block as { type?: unknown } | null)?.type !== "redacted_thinking")
      .map((block: unknown) =>
        (block as { type?: unknown } | null)?.type === "thinking" ? { type: "thinking", thinking: REASONING_PLACEHOLDER } : block
      );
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

/** True when a 200 reply still reports a failure: an `error` member, an `error` event, or finish_reason "error". */
export function replyReportsError(contentType: string, body: string): boolean {
  const parts = /^text\/event-stream/.test(contentType)
    ? sseEvents(body).flatMap(({ event, data }) => (event === "error" ? ["error"] : data === "[DONE]" ? [] : [data]))
    : [body];
  for (const part of parts) {
    if (part === "error") return true;
    try {
      const value = JSON.parse(part) as Record<string, unknown>;
      if (value.error !== undefined || value.type === "error") return true;
      if (Array.isArray(value.choices) && value.choices.some((c: unknown) => (c as { finish_reason?: unknown } | null)?.finish_reason === "error")) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * The reply body as the fixture keeps it: only what replay needs (message content, tool calls, finish or
 * stop reason, token counts). Model reasoning, the provider's name, the response id and the cost are dropped.
 */
export function stripReply(kind: ProviderKind, contentType: string, body: string): string {
  const stream = /^text\/event-stream/.test(contentType);
  if (kind === "chat-completions") {
    if (!stream) return JSON.stringify(stripChatObject(JSON.parse(body) as Record<string, unknown>));
    return sseEvents(body)
      .map(({ data }) => (data === "[DONE]" ? "data: [DONE]\n\n" : `data: ${JSON.stringify(stripChatObject(JSON.parse(data) as Record<string, unknown>))}\n\n`))
      .join("");
  }
  if (!stream) return JSON.stringify(stripAnthropicMessage(JSON.parse(body)));
  // Anthropic: a thinking block keeps its place but its text becomes the placeholder (once); signatures
  // and pings are dropped. Redacted thinking is dropped with its index renumbered.
  const renumber = new Map<number, number>();
  const thinking = new Set<number>();
  let out = "";
  for (const { event, data } of sseEvents(body)) {
    const e = JSON.parse(data) as Record<string, unknown>;
    const type = String(e.type ?? event);
    if (type === "ping") continue;
    let kept: Record<string, unknown>;
    if (type === "message_start") kept = { type, message: stripAnthropicMessage(e.message) };
    else if (type === "message_delta") kept = { type, delta: pick(e.delta, ["stop_reason", "stop_sequence"]), usage: pick(e.usage, ["input_tokens", "output_tokens"]) };
    else if (type === "content_block_start" || type === "content_block_delta" || type === "content_block_stop") {
      const index = Number(e.index);
      if (type === "content_block_start") {
        const blockType = String((e.content_block as { type?: unknown } | undefined)?.type);
        if (blockType === "redacted_thinking") continue;
        renumber.set(index, renumber.size);
        if (blockType === "thinking") {
          thinking.add(index);
          out += `event: ${type}\ndata: ${JSON.stringify({ type, index: renumber.get(index), content_block: { type: "thinking", thinking: "" } })}\n\n`;
          out += `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: renumber.get(index), delta: { type: "thinking_delta", thinking: REASONING_PLACEHOLDER } })}\n\n`;
          continue;
        }
      }
      const at = renumber.get(index);
      if (at === undefined) continue;
      if (type === "content_block_delta" && thinking.has(index)) continue;
      kept = { ...e, index: at };
    } else kept = e;
    out += `event: ${type}\ndata: ${JSON.stringify(kept)}\n\n`;
  }
  return out;
}

const FORWARD_HEADERS = ["content-type", "accept", "anthropic-version", "anthropic-beta", "x-api-key", "authorization"];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (text += chunk));
    req.on("end", () => resolve(text));
    req.on("error", reject);
  });
}

/** The local model endpoint omega talks to: a counting, recording relay (live) or a replay of recorded bodies. */
class ModelGateway {
  step = "setup";
  calls = 0;
  capHit = false;
  readonly errors: string[] = [];
  /** Stops the running omega command on the first failed call or at the cost guard. */
  stop: AbortController = new AbortController();
  /** Live: one place per call, taken when omega sends it, so copies of a request keep their sent order. */
  private readonly slots: (Exchange | undefined)[] = [];
  readonly callsByStep = new Map<string, number>();
  /** Called with the call count after each call is counted. */
  onCall: ((calls: number) => void) | undefined;
  private readonly replay: ReplayQueues;
  private server: Server | undefined;

  constructor(
    readonly mode: Mode,
    private readonly kind: ProviderKind,
    private readonly upstream: string | undefined,
    fixture: Fixture | undefined
  ) {
    this.replay = new ReplayQueues(fixture?.exchanges ?? []);
  }

  /** Live: the recorded exchanges, in the order omega sent the requests. */
  recorded(): Exchange[] {
    return this.slots.filter((exchange): exchange is Exchange => exchange !== undefined);
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        // The error's name only: a message can carry a URL or a reply body.
        this.errors.push(`${this.step}: relay error (${error instanceof Error ? error.name : "unknown"})`);
        this.stop.abort();
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: "demo relay error" } }));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Recorded replies replay never served, per request digest: omega made fewer calls than the live run did. */
  unused(): { readonly digest: string; readonly count: number }[] {
    return this.replay.unused();
  }

  async close(): Promise<void> {
    if (this.server !== undefined) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const text = await readBody(req);
    const path = req.url ?? "/";
    if (req.method !== "POST") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "not_found_error", message: `demo relay: ${req.method} ${path}` } }));
      return;
    }
    if (this.calls >= MAX_MODEL_CALLS) {
      this.capHit = true;
      this.stop.abort();
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "demo cost guard: 300 model calls" } }));
      return;
    }
    this.calls += 1;
    this.callsByStep.set(this.step, (this.callsByStep.get(this.step) ?? 0) + 1);
    this.onCall?.(this.calls);
    const body = JSON.parse(text) as unknown;
    const digest = requestDigest(body);

    if (this.mode === "replay") {
      const next = this.replay.take(digest);
      if ("missing" in next) {
        this.errors.push(`${this.step}: no recorded reply: ${next.missing}`);
        this.stop.abort();
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: `no recorded reply for ${shortDigest(digest)}` } }));
        return;
      }
      res.writeHead(next.response.status, { "content-type": next.response.contentType });
      res.end(next.response.body);
      return;
    }

    const slot = this.slots.length;
    this.slots.push(undefined);
    const headers: Record<string, string> = {};
    for (const name of FORWARD_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const upstream = await fetch(`${this.upstream!.replace(/\/$/, "")}${path}`, { method: "POST", headers, body: text });
    const replyBody = await upstream.text();
    const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
    if (upstream.status === 200 && replyReportsError(contentType, replyBody)) {
      this.errors.push(`${this.step}: model endpoint returned HTTP 200 with an error in the reply`);
      this.stop.abort();
    } else if (upstream.status !== 200) {
      // The status and the error type only: an error body is never printed or recorded.
      let type = "unknown";
      try {
        const parsed = JSON.parse(replyBody) as { error?: { type?: unknown; code?: unknown } | string };
        type = typeof parsed.error === "object" ? String(parsed.error.type ?? parsed.error.code ?? "unknown") : "unknown";
      } catch {
        /* not JSON */
      }
      this.errors.push(`${this.step}: model endpoint returned HTTP ${upstream.status} (${type})`);
      this.stop.abort();
    } else {
      // omega got every byte above; the fixture keeps only what replay needs.
      this.slots[slot] = {
        step: this.step,
        requestDigest: digest,
        request: { method: "POST", path, body: withoutReasoning(body) },
        response: { status: 200, contentType, body: stripReply(this.kind, contentType, replyBody) }
      };
    }
    res.writeHead(upstream.status, { "content-type": contentType });
    res.end(replyBody);
  }
}

/** A scratch copy of the project, with every agent spec's `model` set to the route's provider id. */
function scratch(providerId: string): { dir: string; home: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-b-"));
  const home = mkdtempSync(join(tmpdir(), "omega-rsi-b-home-"));
  cpSync(PROJECT, dir, { recursive: true });
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".agent.json")) {
        const spec = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        writeFileSync(path, `${JSON.stringify({ ...spec, model: providerId }, null, 2)}\n`);
      }
    }
  };
  walk(dir);
  return { dir, home, remove: () => [dir, home].forEach((p) => rmSync(p, { recursive: true, force: true })) };
}

function runOmega(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<CommandRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OMEGA_CLI, ...args], { cwd, env, signal });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    // An abort (first failed call, or the cost guard) kills the command; the caller reports why.
    child.on("error", (error) => (signal.aborted ? undefined : reject(error)));
    child.on("close", (exit) => resolve({ exit, stdout, stderr }));
  });
}

export interface CandidateScore {
  readonly id: string;
  readonly passed: boolean;
  readonly score: number;
  readonly violations: string;
}

/** Parse the per-candidate lines `omega optimize` prints: `- <id>: passed|failed score=<n>[; violations: ...]`. */
export function parseOptimize(stdout: string): { selected: string | undefined; candidates: CandidateScore[] } {
  const selected = /^Selected: (\S+) score=/m.exec(stdout)?.[1];
  const candidates: CandidateScore[] = [];
  for (const match of stdout.matchAll(/^- (\S+): (passed|failed) score=([\d.]+)(?:; violations: (.*))?$/gm)) {
    candidates.push({ id: match[1]!, passed: match[2] === "passed", score: Number(match[3]), violations: match[4] ?? "" });
  }
  return { selected, candidates };
}

const fmt = (n: number): string => n.toFixed(2);

/** What step 7 read from `omega eval --json` and what the demo did with it. */
export interface CheckOutcome {
  readonly score: number;
  readonly passedCases: number;
  readonly cases: number;
  /** The suite's case count. */
  readonly expectedCases: number;
  readonly erroredCases: number;
  /** omega eval's exit code: 0 only when every case passed (`result.passed ? 0 : 1`). */
  readonly exit: number | null;
  /** The selected spec was copied over omega.agent.json. */
  readonly kept: boolean;
}

/**
 * Step 7's text. The bar works as `minScore` does in `omega optimize`: a score below it is a violation
 * (`score < minScore`), so a score equal to the bar clears it. The demo keeps the selected spec on that bar,
 * read from the score, not from omega eval's exit code, which is 1 whenever one case fails. The text says
 * both, so a score exactly on the bar with exit 1 reads as what it is.
 */
export function checkLine(outcome: CheckOutcome, bar: number = BAR): string {
  const { score, passedCases, cases, erroredCases, exit, kept } = outcome;
  const failedCases = cases - passedCases - Math.max(erroredCases, 0);
  const exitMeaning =
    exit === 0
      ? "every case passed"
      : exit === 1 && failedCases > 0
        ? `${failedCases} case${failedCases === 1 ? "" : "s"} failed`
        : exit === 1 && erroredCases > 0
          ? `${erroredCases} case${erroredCases === 1 ? "" : "s"} errored`
          : "the check did not pass";
  const relation = score > bar ? ">" : score === bar ? "=" : "<";
  let decision: string;
  if (kept) decision = "kept as omega.agent.json";
  else if (score < bar) decision = "omega.agent.json unchanged";
  else if (erroredCases < 0) decision = "but the report was unreadable: omega.agent.json unchanged";
  else if (erroredCases > 0) decision = `but ${erroredCases} errored: omega.agent.json unchanged`;
  else if (cases !== outcome.expectedCases) decision = `but ${cases} of ${outcome.expectedCases} cases ran: omega.agent.json unchanged`;
  else decision = "but the copy did not take: omega.agent.json unchanged";
  return (
    `Check: omega eval on the selected spec scored ${fmt(score)} (${passedCases}/${cases}; exit ${exit}: ${exitMeaning}). ` +
    `Bar as in minScore, score >= ${fmt(bar)}: ${fmt(score)} ${relation} ${fmt(bar)}, ${decision}.`
  );
}

export interface MainOptions {
  readonly mode: Mode;
  readonly provider?: ProviderKind;
  readonly fixture?: string;
  readonly print?: (line: string) => void;
  /**
   * Show a call counter while a command runs (only on a terminal; it is erased before each step line). It is
   * written only when the count reaches a multiple of PROGRESS_EVERY, so a recording stays idle between.
   */
  readonly progress?: boolean;
}

export async function main(options: MainOptions): Promise<DemoResult> {
  const print = options.print ?? ((line: string) => console.log(line));
  const steps: Step[] = [];
  const total = 7;
  const say = (id: string, ok: boolean, text: string, data: Record<string, unknown> = {}): Step => {
    const line = `Step ${steps.length + 1}/${total}  ${text}  ${ok ? "PASS" : "FAIL"}`;
    const step = { id, ok, line, data };
    steps.push(step);
    print(line);
    return step;
  };

  let route: Route;
  let fixture: Fixture | undefined;
  if (options.mode === "live") {
    const found = liveRoute(options.provider);
    if ("missing" in found) {
      print(`NEEDS-MODEL-ROUTE: --live needs ${found.missing} in the environment.`);
      return { mode: options.mode, steps, modelCalls: 0, exitCode: 3 };
    }
    route = found;
  } else {
    const path = options.fixture ?? FIXTURE;
    if (!existsSync(path)) {
      print(`No recorded run at ${path}. Run --live first.`);
      return { mode: options.mode, steps, modelCalls: 0, exitCode: 2 };
    }
    fixture = readFixture(path);
    route = { kind: fixture.provider, wireModel: fixture.model, providerId: fixture.providerId, keyEnv: REPLAY_KEY_ENV };
  }

  const gateway = new ModelGateway(options.mode, route.kind, route.upstream, fixture);
  const baseUrl = await gateway.start();
  const project = scratch(route.providerId);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: project.home,
    TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
  };
  // Live, the key (when there is one) reaches omega by inheritance under its own name; replay uses a placeholder.
  const key = options.mode === "live" ? process.env[route.keyEnv] : "replay-no-key";
  if (key !== undefined && key !== "") env[route.keyEnv] = key;
  const provider = ["--provider", route.kind, "--provider-id", route.providerId, "--base-url", baseUrl, "--model", route.wireModel, "--api-key-env", route.keyEnv];

  const omega = async (label: string, args: readonly string[]): Promise<CommandRun> => {
    gateway.step = label;
    gateway.stop = new AbortController();
    gateway.onCall = options.progress
      ? (calls) => {
          if (calls % PROGRESS_EVERY === 0) process.stdout.write(`\r\x1b[K  ... ${label}: ${calls} model calls so far`);
        }
      : undefined;
    try {
      return await runOmega([...args, ...provider], project.dir, env, gateway.stop.signal);
    } finally {
      if (options.progress) {
        gateway.onCall = undefined;
        process.stdout.write("\r\x1b[K");
      }
    }
  };
  const stopped = (): boolean => {
    if (gateway.capHit) print(`ABORT: the cost guard stopped the run at ${MAX_MODEL_CALLS} model calls.`);
    const counts = new Map<string, number>();
    for (const error of gateway.errors) counts.set(error, (counts.get(error) ?? 0) + 1);
    for (const [error, n] of counts) print(`ERROR: ${error}${n > 1 ? ` (${n} calls)` : ""}`);
    return gateway.capHit || gateway.errors.length > 0;
  };
  const readSpec = (name: string): { instructions: string } => JSON.parse(readFileSync(join(project.dir, name), "utf8")) as { instructions: string };

  let aborted = false;
  try {
    const suite = JSON.parse(readFileSync(join(project.dir, "omega.eval.json"), "utf8")) as { cases: unknown[] };
    const current = readSpec("omega.agent.json");
    say(
      "setup",
      suite.cases.length === 10,
      `Agent "Brightdesk support" on ${route.wireModel}. Suite: ${suite.cases.length} questions, one fact each. Bar: ${fmt(BAR)}.`,
      { cases: suite.cases.length }
    );

    // Run 1: three versions, none clears the bar.
    const run1 = await omega("run 1", ["optimize", "--plan", "run-1.optimize.json", "--repeats", String(REPEATS), "--selected-out", "selected-1.agent.json"]);
    if ((aborted = stopped())) return { mode: options.mode, steps, modelCalls: gateway.calls, exitCode: 4 };
    const r1 = parseOptimize(run1.stdout);
    const scores1 = r1.candidates.map((c) => `${c.id} ${fmt(c.score)}`).join(", ");
    // Every version answers every question REPEATS times: at least 3 x 10 x REPEATS model calls.
    const calls1 = gateway.callsByStep.get("run 1") ?? 0;
    say(
      "run-1-scores",
      r1.candidates.length === 3 && calls1 >= 3 * suite.cases.length * REPEATS,
      `Run 1, ${REPEATS} repeats, ${calls1} calls: ${scores1}.`,
      { candidates: r1.candidates, calls: calls1 }
    );
    const best1 = [...r1.candidates].sort((a, b) => b.score - a.score)[0];
    const nearMiss = r1.candidates.find((c) => c.id === "most-facts");
    say(
      "run-1-bar",
      nearMiss !== undefined && nearMiss.score < BAR && nearMiss.score >= 0.6 && !nearMiss.passed,
      `Bar check: most-facts scores ${fmt(nearMiss?.score ?? 0)}, high but below ${fmt(BAR)}, so it is not selected.`,
      { score: nearMiss?.score }
    );
    const kept1 = existsSync(join(project.dir, "selected-1.agent.json")) ? readSpec("selected-1.agent.json") : { instructions: "" };
    say(
      "run-1-kept",
      r1.selected === "current" && kept1.instructions === current.instructions && run1.exit === 1 && r1.candidates.every((c) => !c.passed),
      `Run 1 decision: none cleared ${fmt(BAR)} (top: ${best1?.id} ${fmt(best1?.score ?? 0)}). Kept current. Exit ${run1.exit}: CI fails.`,
      { selected: r1.selected, exit: run1.exit }
    );

    // Run 2: a fourth version that clears the bar.
    const run2 = await omega("run 2", ["optimize", "--plan", "run-2.optimize.json", "--repeats", String(REPEATS), "--selected-out", "selected.agent.json"]);
    if ((aborted = stopped())) return { mode: options.mode, steps, modelCalls: gateway.calls, exitCode: 4 };
    const r2 = parseOptimize(run2.stdout);
    const scores2 = r2.candidates.map((c) => `${c.id} ${fmt(c.score)}`).join(", ");
    const calls2 = gateway.callsByStep.get("run 2") ?? 0;
    say(
      "run-2-scores",
      r2.candidates.length === 4 && calls2 >= 4 * suite.cases.length * REPEATS,
      `Run 2 adds all-facts, ${calls2} calls: ${scores2}.`,
      { candidates: r2.candidates, calls: calls2 }
    );
    const winner = r2.candidates.find((c) => c.id === r2.selected);
    say(
      "run-2-selected",
      r2.selected === "all-facts" && winner !== undefined && winner.passed && winner.score >= BAR && run2.exit === 0,
      `Run 2 decision: ${r2.selected} cleared ${fmt(BAR)} with ${fmt(winner?.score ?? 0)}. Selected it. Exit ${run2.exit}: CI passes.`,
      { selected: r2.selected, exit: run2.exit, score: winner?.score }
    );

    // Check the winner once more on a fresh run, and keep it only when it clears the same bar: score >= BAR,
    // as minScore works in omega optimize. omega eval exits 0 only when every case passes, so the demo reads
    // the score it reports, and the line says both (see checkLine).
    const check = await omega("check", ["eval", "--spec", "selected.agent.json", "--suite", "omega.eval.json", "--json"]);
    if ((aborted = stopped())) return { mode: options.mode, steps, modelCalls: gateway.calls, exitCode: 4 };
    let score = -1;
    let passedCases = -1;
    let cases = -1;
    let erroredCases = -1;
    try {
      const report = JSON.parse(check.stdout) as Record<string, unknown>;
      const num = (key: string): number => (typeof report[key] === "number" ? (report[key] as number) : -1);
      score = num("score");
      passedCases = num("passedCases");
      erroredCases = num("erroredCases");
      cases = passedCases + num("failedCases") + Math.max(erroredCases, 0);
    } catch {
      /* reported as FAIL below */
    }
    const clears = score >= BAR && erroredCases === 0 && cases === suite.cases.length;
    if (clears) cpSync(join(project.dir, "selected.agent.json"), join(project.dir, "omega.agent.json"));
    const keptNow = readSpec("omega.agent.json");
    const selectedSpec = existsSync(join(project.dir, "selected.agent.json")) ? readSpec("selected.agent.json") : { instructions: "" };
    const kept = clears && keptNow.instructions === selectedSpec.instructions;
    say(
      "check-and-keep",
      kept,
      checkLine({ score, passedCases, cases, expectedCases: suite.cases.length, erroredCases, exit: check.exit, kept }),
      { score, passedCases, cases, exit: check.exit, kept }
    );
  } finally {
    project.remove();
    await gateway.close();
    if (aborted) print(`Model calls: ${gateway.calls} (cost guard ${MAX_MODEL_CALLS}). Mode: ${options.mode}. Stopped early.`);
  }

  const unused = options.mode === "replay" ? gateway.unused() : [];
  const unusedReplies = unused.reduce((n, u) => n + u.count, 0);
  if (unusedReplies > 0) {
    print(
      `ERROR: ${unusedReplies} recorded replies were never asked for (${unused.map((u) => `request ${shortDigest(u.digest)} x${u.count}`).join(", ")}): ` +
        "omega made fewer calls than the live run."
    );
  }
  const passed = steps.filter((s) => s.ok).length;
  print(`Model calls: ${gateway.calls} (cost guard ${MAX_MODEL_CALLS}). Mode: ${options.mode}. Steps passed: ${passed}/${total}.`);

  if (options.mode === "live") {
    const out: Fixture = {
      description:
        "Replies recorded from one --live run of examples/demos/rsi-b/demo.ts, in the endpoint's wire format, cut to what replay needs: " +
        "message content, tool calls, finish or stop reason and token counts. Reasoning text, provider name, response id and cost are dropped. " +
        "Request bodies are omega's (without reasoning); no headers are stored. Each exchange names its request by requestDigest: " +
        "sha256 over the request's model, system prompt, messages and tools, without reasoning and with the memory ids in remember " +
        "tool results numbered (see requestDigest in demo.ts).",
      provider: route.kind,
      model: route.wireModel,
      providerId: route.providerId,
      recordedAt: new Date().toISOString(),
      exchanges: gateway.recorded()
    };
    const fixturePath = options.fixture ?? FIXTURE;
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, `${JSON.stringify(out, null, 2)}\n`);
  }
  return { mode: options.mode, steps, modelCalls: gateway.calls, exitCode: passed === total && unusedReplies === 0 ? 0 : 1 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const valueOf = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const provider = valueOf("--provider");
  if (provider !== undefined && provider !== "anthropic" && provider !== "chat-completions") {
    console.error(`--provider must be anthropic or chat-completions; got ${provider}`);
    process.exit(2);
  }
  const fixture = valueOf("--fixture");
  const result = await main({
    mode: argv.includes("--live") ? "live" : "replay",
    progress: process.stdout.isTTY === true,
    ...(provider !== undefined ? { provider } : {}),
    ...(fixture !== undefined ? { fixture } : {})
  });
  process.exitCode = result.exitCode;
}
