// RSI demo, part d: population self-improvement.
//
// Three islands improve one function, `parseDuration`, at the same time. Each island runs Omega's
// `recursivelySelfImprove` loop inside `runDistributedRsi`. After every epoch each island's best
// version goes to a shared elite pool, and the next epoch each island starts from a version in that
// pool, so the islands share winners. A new version is kept only when the evaluator in task.ts
// scores it higher than the version it replaces. At the end, one generation of
// `evolveBranchPopulation` runs on a real git repository in a temp directory.
//
//   node --import tsx examples/demos/rsi-d/demo.ts --scripted   # no model: fixed edits per island
//   node --import tsx examples/demos/rsi-d/demo.ts --live       # a real model; records fixtures/live-run.json
//   node --import tsx examples/demos/rsi-d/demo.ts --replay     # replays fixtures/live-run.json
//   node --import tsx examples/demos/rsi-d/demo.ts --check-route  # names the route --live would use
//   --pace=<ms> waits after each line (for a recording); --provider=<kind> picks the --live route.
//
// --live picks its model route from the environment (it reads the values and never prints a key or URL):
//   OpenAI-compatible chat:  OMEGA_MODEL_BASE_URL, OMEGA_MODEL, and OMEGA_MODEL_API_KEY if the endpoint
//                            needs one (all read by Omega's gatewayModel(); OMEGA_MODEL is the model id)
//   Anthropic:               ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY            (model claude-sonnet-5-5)
// When both are set, the OpenAI-compatible route is used; --provider=anthropic|openai-compatible chooses.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnthropicMessagesProvider,
  createGitBranchStore,
  createInMemoryElitePool,
  evolveBranchPopulation,
  gatewayModel,
  runAgent,
  runDistributedRsi,
  type CapabilityArtifact,
  type EliteRecord,
  type IslandSpec,
  type ModelProvider
} from "@omega/core";
import { CHECKS, GOAL, START_SOURCE, createDurationEvaluator, nextScriptedEdit, type Score } from "./task.ts";

export type Mode = "scripted" | "live" | "replay";
export type ProviderKind = "anthropic" | "openai-compatible";

/** The Anthropic model --live uses. The OpenAI-compatible route uses the model OMEGA_MODEL names. */
export const ANTHROPIC_MODEL = "claude-sonnet-5-5";
export const MAX_MODEL_CALLS = 300;
// The coordinator seeds island i with the i-th best version in the pool. With this order the best
// version of an epoch goes to a different island the next epoch, so winners really move.
export const ISLANDS = ["format", "units", "input"] as const;
export const EPOCHS = 4;
export const ISLAND_BUDGET = 3;
/** How often the coordinator re-scores each island's best version before it compares them. */
export const EVALS_PER_ELITE = 500;
export const LIVE_RUN_FIXTURE = new URL("./fixtures/live-run.json", import.meta.url);

/**
 * The environment variables each --live route needs (names only). The OpenAI-compatible route also
 * sends OMEGA_MODEL_API_KEY as a bearer token when it is set; a relay that needs no key works without.
 */
export const ROUTE_ENV: Readonly<Record<ProviderKind, readonly string[]>> = {
  "openai-compatible": ["OMEGA_MODEL_BASE_URL", "OMEGA_MODEL"],
  anthropic: ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"]
};

const FOCUS: Record<string, string> = {
  units: "the time units it reads (s, m, h, d)",
  input: "bad or messy input: values that are not strings, empty text, spaces around the text, upper case",
  format: "the number format: spaces between parts, decimal numbers such as 1.5"
};

/** One proposed change and what the evaluator and the loop did with it. */
export interface Decision {
  readonly epoch: number;
  readonly island: string;
  readonly change: string;
  readonly before: number;
  readonly after: number;
  readonly loads: boolean;
  readonly kept: boolean;
  /** The candidate version itself. */
  readonly source: string;
}

export interface DemoResult {
  readonly lines: readonly string[];
  readonly decisions: readonly Decision[];
  readonly fitnessByEpoch: readonly number[];
  readonly stoppedReason: string;
  readonly bestSource: string;
  readonly bestScore: Score;
  readonly modelCalls: number;
  /** --replay: recorded replies the run did not use. Always 0: a replay that leaves one unused throws ReplayDivergedError. */
  readonly unusedReplies: number;
  /** Model-coder requests made, and how many of them failed (an HTTP or network error). */
  readonly coderRequests: number;
  readonly failedRequests: number;
  readonly git: { readonly committed: readonly string[]; readonly dropped: readonly string[]; readonly survivors: readonly string[] } | undefined;
}

export interface DemoOptions {
  readonly mode: Mode;
  readonly log?: (line: string) => void;
  /** Where --live writes and --replay reads the recorded run. Default fixtures/live-run.json. */
  readonly fixture?: URL;
  /** --live only: the route to use. Default: Anthropic when its variables are set, else OpenAI-compatible. */
  readonly provider?: ProviderKind;
}

/** Thrown when --live has no model route, or --replay has no recorded run. */
export class DemoSetupError extends Error {
  override readonly name = "DemoSetupError";
}

/** What fixtures/live-run.json holds. */
export interface LiveRunRecording {
  readonly description: string;
  readonly provider: ProviderKind;
  readonly model: string;
  /** The lines the live run printed. */
  readonly transcript: readonly string[];
  readonly exchanges: readonly RecordedExchange[];
}

// ---------------------------------------------------------------------------------------------
// Model transport: --live counts and records each exchange; --replay answers from the recording.
// ---------------------------------------------------------------------------------------------

export interface RecordedExchange {
  /**
   * `sha256:<64 hex>` over the request's model, system and messages (see `requestDigest`). Copies of one
   * request share it. A fixture written before this field was named holds the bare hex as `key`;
   * `readRecording` still reads that.
   */
  readonly requestDigest: string;
  readonly url: string;
  readonly request: { readonly model: unknown; readonly system: unknown; readonly messages: unknown };
  /**
   * The response exactly as the vendor sent it (its wire format: JSON or an event stream). Status 0
   * means the request failed before any response (a network error); the body is then empty.
   */
  readonly response: { readonly status: number; readonly contentType: string; readonly body: string };
}

/** Thrown by --replay when the run asks for a reply the recording does not hold. */
export class ReplayDivergedError extends Error {
  override readonly name = "ReplayDivergedError";
}

/** What a recording names a request by: `sha256:` and the hex digest of its model, system and messages. */
export function requestDigest(body: Record<string, unknown>): string {
  return `sha256:${createHash("sha256").update(JSON.stringify({ model: body.model, system: body.system, messages: body.messages })).digest("hex")}`;
}

/** A digest short enough for a message: `sha256:` and its first 12 hex digits. */
const shortDigest = (digest: string) => digest.slice(0, "sha256:".length + 12);

function parseBody(init: RequestInit | undefined): Record<string, unknown> {
  return typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
}

const urlOf = (input: string | URL | Request): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/** The model transport of a --live or --replay run (exported for the record/replay tests). */
export interface Transport {
  readonly provider: ModelProvider;
  readonly kind: ProviderKind;
  readonly model: string;
  calls(): number;
  /** --replay: recorded replies the run did not use. */
  unused(): number;
  /** --replay: the unused replies per request digest. */
  unusedDetail?(): readonly { readonly digest: string; readonly count: number }[];
  finish(transcript: readonly string[]): void;
}

const isSet = (name: string) => (process.env[name] ?? "") !== "";

/** The --live route the environment provides, or a NEEDS-MODEL-ROUTE error naming the variables. */
export function chooseRoute(prefer?: ProviderKind): ProviderKind {
  const ready = (kind: ProviderKind) => ROUTE_ENV[kind].every(isSet);
  if (prefer !== undefined) {
    if (ready(prefer)) return prefer;
    const missing = ROUTE_ENV[prefer].filter((n) => !isSet(n));
    throw new DemoSetupError(`NEEDS-MODEL-ROUTE: --provider=${prefer} needs ${missing.join(", ")} in the environment`);
  }
  if (ready("openai-compatible")) return "openai-compatible";
  if (ready("anthropic")) return "anthropic";
  throw new DemoSetupError(
    `NEEDS-MODEL-ROUTE: --live needs ${ROUTE_ENV["openai-compatible"].join(" + ")} (+ OMEGA_MODEL_API_KEY if the endpoint needs one) ` +
    `or ${ROUTE_ENV.anthropic.join(" + ")} in the environment`
  );
}

function buildProvider(kind: ProviderKind, model: string, fetchImpl: typeof fetch, replay: boolean): ModelProvider {
  if (kind === "anthropic") {
    return new AnthropicMessagesProvider({
      id: `anthropic:${model}`,
      model,
      baseUrl: replay ? "http://replay.invalid" : process.env.ANTHROPIC_BASE_URL!,
      authMode: "apiKey",
      // Read at egress; the demo never stores or prints it.
      token: () => (replay ? "replay-has-no-key" : process.env.ANTHROPIC_API_KEY ?? ""),
      fetch: fetchImpl
    });
  }
  // Omega's gatewayModel() reads OMEGA_MODEL_BASE_URL, OMEGA_MODEL_API_KEY and OMEGA_MODEL itself.
  return replay
    ? gatewayModel({ env: {}, id: "gateway", model, baseUrl: "http://replay.invalid/v1", apiKey: "replay-has-no-key", fetch: fetchImpl })
    : gatewayModel({ fetch: fetchImpl });
}

export function liveTransport(fixture: URL, prefer: ProviderKind | undefined): Transport {
  const kind = chooseRoute(prefer);
  const model = kind === "anthropic" ? ANTHROPIC_MODEL : process.env.OMEGA_MODEL!;
  // Each exchange takes its place when its request is sent, not when the reply arrives: two copies of
  // one request in flight at once stay in the order they were sent, which is the order a replay asks
  // for them in. (A request still in flight when the run ends has no reply and is not written.)
  const exchanges: (RecordedExchange | undefined)[] = [];
  let calls = 0;
  const realFetch = globalThis.fetch;
  const recordingFetch: typeof fetch = async (input, init) => {
    calls += 1;
    if (calls > MAX_MODEL_CALLS) throw new Error(`cost guard: more than ${MAX_MODEL_CALLS} model calls`);
    const body = parseBody(init);
    const slot = exchanges.push(undefined) - 1;
    const record = (response: RecordedExchange["response"]) => {
      exchanges[slot] = {
        requestDigest: requestDigest(body),
        url: new URL(urlOf(input)).pathname,
        request: { model: body.model, system: body.system, messages: body.messages },
        response
      };
    };
    let response: Response;
    let text: string;
    try {
      response = await realFetch(input, init);
      // A stream that drops after its headers fails here; it is recorded as the failed call it was.
      text = await response.text();
    } catch (error) {
      record({ status: 0, contentType: "", body: "" });
      throw error;
    }
    const contentType = response.headers.get("content-type") ?? "application/json";
    record({ status: response.status, contentType, body: text });
    return new Response(text, { status: response.status, headers: { "content-type": contentType } });
  };
  return {
    provider: buildProvider(kind, model, recordingFetch, false),
    kind,
    model,
    calls: () => calls,
    unused: () => 0,
    finish: (transcript) => {
      mkdirSync(new URL(".", fixture), { recursive: true });
      const recording: LiveRunRecording = {
        description:
          `Recorded by a --live run of examples/demos/rsi-d/demo.ts (${kind}, model ${model}). Each response is in the ` +
          "vendor's wire format, cut down to what a replay needs: message content, tool calls, finish reason and token " +
          "counts. Reasoning text, provider metadata, response ids and costs are dropped (where a reply reasoned, one fixed " +
          "marker stands for its reasoning). Each exchange names its request by requestDigest, the sha256 of the request's " +
          "model, system and messages; copies of one request are kept in the order they were sent. No request headers are recorded.",
        provider: kind,
        model,
        transcript,
        exchanges: exchanges
          .filter((e): e is RecordedExchange => e !== undefined)
          .map((e) => ({ ...e, response: { ...e.response, body: stripForFixture(e.url, e.response) } }))
      };
      writeFileSync(fixture, `${JSON.stringify(recording, null, 2)}\n`);
    }
  };
}

// ---------------------------------------------------------------------------------------------
// What a fixture keeps of a response: only what a replay needs.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** `obj` with only `keys`, in that order, and only the ones it has. */
function pick(obj: unknown, keys: readonly string[]): Json | undefined {
  if (!isObject(obj)) return undefined;
  const out: Json = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}
const CHAT_USAGE = ["prompt_tokens", "completion_tokens", "total_tokens"];
const ANTHROPIC_USAGE = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];
const THINKING = new Set(["thinking", "redacted_thinking"]);
/**
 * Stands in for a Chat Completions reply's reasoning text, which a fixture does not keep. The runtime
 * asks again after a turn that only reasoned, but fails a turn that returned nothing; without a marker
 * a replay would see the second where the live run saw the first.
 */
export const REASONING_MARKER = "[reasoning not recorded]";
const REASONING_FIELDS = ["reasoning", "reasoning_content"];

/** `seen` is per response: only its first reasoning part keeps the marker. */
function stripChatChoice(choice: unknown, field: "message" | "delta", seen: Set<unknown>): Json | undefined {
  if (!isObject(choice)) return undefined;
  const part = pick(choice[field], ["role", "content", "tool_calls"]) ?? {};
  const from = isObject(choice[field]) ? (choice[field] as Json) : {};
  const reasoned = [...REASONING_FIELDS, "reasoning_details"].some((k) => from[k] !== undefined && from[k] !== null && from[k] !== "" && !(Array.isArray(from[k]) && from[k].length === 0));
  const index = choice.index ?? 0;
  if (reasoned && !seen.has(index)) {
    seen.add(index);
    part[REASONING_FIELDS.find((k) => typeof from[k] === "string" && from[k] !== "") ?? "reasoning"] = REASONING_MARKER;
  }
  return { index, [field]: part, finish_reason: choice.finish_reason ?? null };
}

function stripChatBody(o: Json, field: "message" | "delta", seen = new Set<unknown>()): Json | undefined {
  const choices = Array.isArray(o.choices) ? o.choices.map((c) => stripChatChoice(c, field, seen)).filter(isObject) : [];
  const usage = pick(o.usage, CHAT_USAGE);
  const out: Json = { ...(field === "delta" ? { object: "chat.completion.chunk" } : { object: "chat.completion" }), choices };
  if (usage !== undefined && Object.keys(usage).length > 0) out.usage = usage;
  // A stream chunk that only carried reasoning or metadata carries nothing after the cut.
  const empty = choices.every((c) => Object.keys(c[field] as Json).length === 0 && c.finish_reason === null);
  return field === "delta" && empty && out.usage === undefined ? undefined : out;
}

function stripAnthropicMessage(m: unknown): Json {
  const o = isObject(m) ? m : {};
  const content = Array.isArray(o.content) ? o.content.filter((b) => !(isObject(b) && THINKING.has(String(b.type)))) : o.content;
  return { type: o.type ?? "message", role: o.role ?? "assistant", content, stop_reason: o.stop_reason ?? null, stop_sequence: o.stop_sequence ?? null, usage: pick(o.usage, ANTHROPIC_USAGE) ?? {} };
}

function stripAnthropicEvent(o: Json, droppedBlocks: Set<unknown>): Json | undefined {
  switch (o.type) {
    case "ping":
      return undefined;
    case "message_start":
      return { type: o.type, message: stripAnthropicMessage(o.message) };
    case "content_block_start":
      if (isObject(o.content_block) && THINKING.has(String(o.content_block.type))) {
        droppedBlocks.add(o.index);
        return undefined;
      }
      return o;
    case "content_block_delta":
    case "content_block_stop":
      if (droppedBlocks.has(o.index)) return undefined;
      if (isObject(o.delta) && (o.delta.type === "thinking_delta" || o.delta.type === "signature_delta")) return undefined;
      return o;
    case "message_delta":
      return { type: o.type, delta: pick(o.delta, ["stop_reason", "stop_sequence"]) ?? {}, usage: pick(o.usage, ANTHROPIC_USAGE) ?? {} };
    default:
      return o;
  }
}

/** One recorded response body cut down to what a replay needs (see the fixture's description). */
export function stripForFixture(url: string, response: { status: number; contentType: string; body: string }): string {
  if (response.status === 0) return "";
  const wire = url.endsWith("/messages") ? "anthropic" : "chat";
  if (response.status < 200 || response.status >= 300) {
    // An error keeps its type, code and message only.
    try {
      const o = JSON.parse(response.body) as Json;
      const error = isObject(o.error) ? o.error : o;
      return JSON.stringify({ ...(wire === "anthropic" ? { type: "error" } : {}), error: pick(error, ["type", "code", "message"]) ?? {} });
    } catch {
      return response.body.slice(0, 300);
    }
  }
  if (!response.contentType.includes("event-stream")) {
    const o = JSON.parse(response.body) as Json;
    return JSON.stringify(wire === "anthropic" ? stripAnthropicMessage(o) : stripChatBody(o, "message"));
  }
  // An event stream: cut each `data:` event; drop comments, ids and events left empty.
  const droppedBlocks = new Set<unknown>();
  const reasoned = new Set<unknown>();
  const events: string[] = [];
  for (const block of response.body.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l !== "" && !l.startsWith(":") && !l.startsWith("id:"));
    const dataLine = lines.find((l) => l.startsWith("data:"));
    if (dataLine === undefined) continue;
    const data = dataLine.slice("data:".length).trim();
    if (data === "[DONE]") {
      events.push("data: [DONE]");
      continue;
    }
    const o = JSON.parse(data) as Json;
    const cut = wire === "anthropic" ? stripAnthropicEvent(o, droppedBlocks) : stripChatBody(o, "delta", reasoned);
    if (cut === undefined) continue;
    const eventLine = lines.find((l) => l.startsWith("event:"));
    events.push(`${eventLine !== undefined ? `${eventLine}\n` : ""}data: ${JSON.stringify(cut)}`);
  }
  return `${events.join("\n\n")}\n\n`;
}

/** Reads a recording. An exchange from an older fixture that holds `key` (bare hex) gets its `requestDigest`. */
export function readRecording(fixture: URL): LiveRunRecording {
  if (!existsSync(fixture)) {
    throw new DemoSetupError(`no recorded live run at ${fixture.pathname}: run --live once to record it`);
  }
  const recording = JSON.parse(readFileSync(fixture, "utf8")) as LiveRunRecording;
  return {
    ...recording,
    exchanges: recording.exchanges.map((e) => {
      const { key, ...rest } = e as RecordedExchange & { key?: unknown };
      return typeof e.requestDigest === "string" || typeof key !== "string" ? rest : { ...rest, requestDigest: `sha256:${key}` };
    })
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The recorded replies, one queue per request digest. Copies of one request get that request's replies
 * in the order the live run sent them; different requests may come in any order (islands run at the
 * same time, so replay can interleave them differently). A request never gets another request's reply.
 */
class ReplayQueues {
  private readonly queues = new Map<string, RecordedExchange[]>();
  private readonly served = new Map<string, number>();
  private readonly replies: number;
  private calls = 0;

  constructor(exchanges: readonly RecordedExchange[]) {
    for (const exchange of exchanges) {
      const queue = this.queues.get(exchange.requestDigest);
      if (queue === undefined) this.queues.set(exchange.requestDigest, [exchange]);
      else queue.push(exchange);
    }
    this.replies = exchanges.length;
  }

  /** The next recorded reply for `digest`, or a ReplayDivergedError that says why there is none. */
  take(digest: string): RecordedExchange {
    this.calls += 1;
    const queue = this.queues.get(digest);
    const next = queue?.shift();
    if (next !== undefined) {
      this.served.set(digest, (this.served.get(digest) ?? 0) + 1);
      return next;
    }
    if (queue === undefined) {
      throw new ReplayDivergedError(
        `replay: call ${this.calls} sends request ${shortDigest(digest)}, which the recording does not hold ` +
        `(it holds ${plural(this.queues.size, "request", "requests")}, ${plural(this.replies, "reply", "replies")}); the run diverged from the recording`
      );
    }
    const held = this.served.get(digest) ?? 0;
    throw new ReplayDivergedError(
      `replay: call ${this.calls} is copy ${held + 1} of request ${shortDigest(digest)}, but the recording holds ` +
      `${plural(held, "copy", "copies")} of it; the run diverged from the recording`
    );
  }

  /** Recorded replies no call has taken, per request digest. */
  unused(): { readonly digest: string; readonly count: number }[] {
    return [...this.queues].filter(([, queue]) => queue.length > 0).map(([digest, queue]) => ({ digest, count: queue.length }));
  }
}

export function replayTransport(fixture: URL): Transport {
  const recorded = readRecording(fixture);
  const queues = new ReplayQueues(recorded.exchanges);
  let calls = 0;
  const replayFetch: typeof fetch = async (_input, init) => {
    calls += 1;
    const found = queues.take(requestDigest(parseBody(init)));
    if (found.response.status === 0) throw new TypeError("fetch failed (a network error, as recorded)");
    return new Response(found.response.body, { status: found.response.status, headers: { "content-type": found.response.contentType } });
  };
  return {
    provider: buildProvider(recorded.provider, recorded.model, replayFetch, true),
    kind: recorded.provider,
    model: recorded.model,
    calls: () => calls,
    unused: () => queues.unused().reduce((n, u) => n + u.count, 0),
    unusedDetail: () => queues.unused(),
    finish: () => {}
  };
}

export const codeOf = (text: string): string => {
  const fenced = /```(?:js|javascript|ts)?\s*\n([\s\S]*?)```/.exec(text);
  // The evaluator wants the function expression: drop a closing `;` and any trailing `//` comments.
  return (fenced ? fenced[1]! : text).trim().replace(/(?:\s*(?:;|\/\/[^\n]*))+$/, "");
};

/** True when `error`, or an error in its `cause` chain, is a replay divergence. */
function isReplayDivergence(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth += 1) {
    if (e instanceof ReplayDivergedError || e.message.includes("the run diverged from the recording")) return true;
  }
  return false;
}

/** A short, value-free description of a failed model call: its HTTP status, or "network". */
function failureOf(error: unknown): string {
  const status = /\b(?:failed|status)[: ]+(\d{3})\b/.exec(String(error instanceof Error ? error.message : error))?.[1];
  return status === undefined ? "network or provider error" : `HTTP ${status}`;
}
const changeOf = (text: string): string => /^CHANGE:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "(no CHANGE line)";

function modelCoder(island: string, provider: ModelProvider, callsSoFar: () => number, tally: { tried: number; failed: number }) {
  const coder = {
    name: `coder-${island}`,
    instructions:
      `You improve one JavaScript function. Your focus is ${FOCUS[island]}. ` +
      "Make ONE small change within your focus. Reply with the complete new version as one arrow function " +
      "`(text) => { ... }` in a ```js block, then one line `CHANGE: <what you changed, at most 10 words>`.",
    model: provider.id
  };
  return async (current: string): Promise<{ source: string; change: string }> => {
    // A failed call, or the cost guard, becomes a candidate that changes nothing: the evaluator
    // scores it no higher, so the loop discards it and the run goes on (and is still recorded).
    if (callsSoFar() >= MAX_MODEL_CALLS) return { source: current, change: `no call: the cost guard (${MAX_MODEL_CALLS} calls) is reached` };
    tally.tried += 1;
    try {
      const reply = await runAgent(coder, `Goal: ${GOAL}\nCurrent version:\n${current}`, { providers: [provider] });
      const text = typeof reply.content === "string" ? reply.content : JSON.stringify(reply.content);
      return { source: codeOf(text), change: changeOf(text) };
    } catch (error) {
      if (isReplayDivergence(error)) throw error;
      tally.failed += 1;
      return { source: current, change: `model call failed (${failureOf(error)})` };
    }
  };
}

// ---------------------------------------------------------------------------------------------
// The demo.
// ---------------------------------------------------------------------------------------------

const fmt = (s: Score) => `${s.passed}/${s.total}`;

export async function runDemo(options: DemoOptions): Promise<DemoResult> {
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(line);
    (options.log ?? console.log)(line);
  };
  const fixture = options.fixture ?? LIVE_RUN_FIXTURE;
  const transport = options.mode === "live"
    ? liveTransport(fixture, options.provider)
    : options.mode === "replay" ? replayTransport(fixture) : undefined;
  const scorer = createDurationEvaluator();
  const decisions: Decision[] = [];
  const pool = createInMemoryElitePool();
  let published = 0;
  const epochTips: EliteRecord[] = [];
  let seedFrontier: readonly EliteRecord[] = [];
  const tally = { tried: 0, failed: 0 };

  const source = transport === undefined
    ? "scripted coder, no model"
    : `${options.mode === "live" ? "live" : "replay of a recorded live run,"} ${transport.kind} model ${transport.model}`;
  log(`setup: task parseDuration, ${CHECKS.length} fixed checks; ${ISLANDS.length} islands (${ISLANDS.join(", ")}); coder: ${source}`);
  log(`setup: start version scores ${fmt(scorer.score(START_SOURCE))}; a change is kept only if it scores higher`);

  // The islands run at the same time, so with a real model their order depends on reply latency.
  // So that a replay prints and decides exactly what the live run did, each island's lines wait in
  // `held` until every island's loop for the epoch is over, and the coordinator then re-scores the
  // islands one at a time in a fixed order (it draws from one shared random sampler).
  const held = new Map<string, string[]>(ISLANDS.map((id) => [id, []]));
  const waiting = new Map<string, () => void>();
  const arrive = (id: string) => new Promise<void>((release) => {
    waiting.set(id, release);
    if (waiting.size < ISLANDS.length) return;
    for (const island of ISLANDS) {
      for (const line of held.get(island)!) log(line);
      held.set(island, []);
    }
    waiting.get(ISLANDS[0])!();
  });
  const finished = (id: string) => {
    const next = ISLANDS[ISLANDS.indexOf(id as (typeof ISLANDS)[number]) + 1];
    // setImmediate: let this island draw its last sample and publish before the next one starts.
    if (next !== undefined) setImmediate(() => waiting.get(next)!());
    else waiting.clear();
  };

  const islandSpecs: IslandSpec[] = ISLANDS.map((id) => {
    // The scripted coder remembers which of its edits were discarded on which version.
    const discardedOn = new Map<string, Set<string>>();
    const propose: (current: string) => Promise<{ source: string; change: string; editId?: string }> = transport
      ? modelCoder(id, transport.provider, transport.calls, tally)
      : async (current: string) => {
        const next = nextScriptedEdit(id, current, discardedOn.get(current));
        return next === undefined
          ? { source: current, change: "no edit left (resubmits the same version)" }
          : { source: next.source, change: next.note, editId: next.id };
      };
    // What this island's loop is doing right now: the score of its current version, and the
    // candidate the coder last proposed (until the loop keeps it or the island's run ends).
    let current: Score | undefined;
    let pending: { source: string; change: string; epoch: number; from: string; editId?: string; score?: Score } | undefined;
    let epoch = 0;
    const settle = (kept: boolean) => {
      if (pending?.score === undefined || current === undefined) return;
      const after = pending.score;
      decisions.push({ epoch: pending.epoch, island: id, change: pending.change, before: current.passed, after: after.passed, loads: after.loads, kept, source: pending.source });
      const verdict = kept ? "KEPT" : after.loads ? "DISCARDED (not higher)" : "DISCARDED (does not load)";
      held.get(id)!.push(`epoch ${pending.epoch} ${id.padEnd(6)} tried: ${pending.change}; score ${fmt(after)} vs ${fmt(current)} -> ${verdict}`);
      if (kept) current = after;
      else if (pending.editId !== undefined) {
        const seen = discardedOn.get(pending.from) ?? new Set<string>();
        seen.add(pending.editId);
        discardedOn.set(pending.from, seen);
      }
      pending = undefined;
    };
    const loopEvaluator = {
      evaluate: async (src: string) => {
        const s = scorer.score(src);
        if (pending !== undefined && pending.source === src && pending.score === undefined) pending.score = s;
        else if (pending === undefined) current = s;
        return { passes: s.loads, fitness: s.passed / s.total };
      }
    };
    // The coordinator re-evaluates each island's final version; its first call means the island's
    // loop for this epoch is over, so a candidate still pending was not kept.
    let reEvaluations = 0;
    const coordinatorEvaluator = {
      evaluate: async (src: string) => {
        if (reEvaluations === 0) {
          settle(false);
          await arrive(id);
        }
        reEvaluations += 1;
        const verdict = await scorer.evaluate(src);
        if (reEvaluations === EVALS_PER_ELITE) {
          reEvaluations = 0;
          finished(id);
        }
        return verdict;
      }
    };
    return {
      id,
      model: transport?.provider.id,
      evaluator: coordinatorEvaluator,
      makeInput: (seed: string | undefined) => {
        epoch = Math.floor(published / ISLANDS.length);
        let artifactSource = seed ?? START_SOURCE;
        current = undefined;
        if (seed !== undefined) {
          const index = ISLANDS.indexOf(id as (typeof ISLANDS)[number]);
          const given = seedFrontier.length > 0 ? seedFrontier[index % seedFrontier.length] : undefined;
          const from = given?.source === seed ? given : epochTips.find((e) => e.source === seed);
          const owner = from?.islandId ?? "?";
          const what = owner === id ? "its own best version" : `the best version of island ${owner}`;
          log(`epoch ${epoch} ${id.padEnd(6)} starts from ${what} (${fmt(scorer.score(seed))})`);
        }
        return {
          artifact: {
            readSource: () => artifactSource,
            writeSource: (next: string) => {
              artifactSource = next;
              if (pending !== undefined && pending.source === next) settle(true);
            }
          },
          goal: GOAL,
          codegen: {
            improve: async (cur: string) => {
              const next = await propose(cur);
              pending = { source: next.source, change: next.change, epoch, from: cur, ...(next.editId ? { editId: next.editId } : {}) };
              return { source: next.source };
            }
          },
          evaluator: loopEvaluator,
          consciousness: { memory: [], learnings: [], identity: { island: id }, generation: 0 }
        };
      }
    } as IslandSpec;
  });

  const elitePool = {
    publish: (elite: EliteRecord) => {
      pool.publish(elite);
      epochTips.push(elite);
      published += 1;
      if (published % ISLANDS.length === 0) {
        const epoch = published / ISLANDS.length - 1;
        const tips = epochTips.filter((e) => e.id.endsWith(`-e${epoch}`));
        const best = ISLANDS.map((id) => `${id} ${fmt(scorer.score(tips.find((e) => e.islandId === id)!.source))}`);
        log(`epoch ${epoch} best per island: ${best.join(", ")}`);
      }
    },
    recallFrontier: (limit: number) => {
      const frontier = pool.recallFrontier(limit) as EliteRecord[];
      // runDistributedRsi recalls max(islands, 8) elites to seed an epoch, and seeds island i with
      // frontier[i % length]; its other recalls ask for at least 16.
      if (limit === Math.max(ISLANDS.length, 8)) seedFrontier = frontier;
      return frontier;
    }
  };

  let seed = 7;
  const sampler = { uniform: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 };
  let result: Awaited<ReturnType<typeof runDistributedRsi>>;
  try {
    result = await runDistributedRsi(islandSpecs, {
      elitePool,
      sampler,
      epochs: EPOCHS,
      islandBudget: ISLAND_BUDGET,
      evaluationsPerElite: EVALS_PER_ELITE
    });
  } catch (error) {
    // Keep what a live run already paid for: write the exchanges so far, then fail.
    if (options.mode === "live") transport?.finish([...lines, `run stopped early: ${error instanceof Error ? error.name : "error"}`]);
    throw error;
  }

  const bestSource = result.globalBest?.source ?? START_SOURCE;
  const bestScore = scorer.score(bestSource);
  log(`population: global best by epoch ${result.fitnessByEpoch.map((f) => `${Math.round(f * CHECKS.length)}/${CHECKS.length}`).join(" -> ")}; stopped: ${result.stoppedReason}`);
  log(`population: best version scores ${fmt(bestScore)}${bestScore.failed.length > 0 ? `; still fails: ${bestScore.failed.join(", ")}` : ""}`);

  const kept = decisions.filter((d) => d.kept);
  const dropped = decisions.filter((d) => !d.kept);
  const keptOk = kept.filter((d) => d.loads && d.after > d.before).length;
  const droppedOk = dropped.filter((d) => !(d.loads && d.after > d.before)).length;
  const gate = keptOk === kept.length && droppedOk === dropped.length;
  log(`gate: ${kept.length} kept, all scored higher (${keptOk}/${kept.length}); ${dropped.length} discarded, none scored higher (${droppedOk}/${dropped.length}) -> ${gate ? "PASS" : "FAIL"}`);

  const loser = dropped.find((d) => d.loads && d.after < d.before);
  const git = await runGitGeneration(bestSource, loser?.source, log, scorer.score);

  const modelCalls = transport?.calls() ?? 0;
  const callsLine = `model calls: ${modelCalls} (cap ${MAX_MODEL_CALLS})${transport ? `, failed ${tally.failed} of ${tally.tried} coder requests` : ""}`;
  // A live run where every request failed recorded no model behaviour, so it writes no fixture.
  if (!(tally.tried > 0 && tally.failed === tally.tried)) transport?.finish([...lines, callsLine]);
  log(callsLine);
  // A replay that leaves a recorded reply unused made fewer calls than the live run: it did not replay it.
  const unused = transport?.unusedDetail?.() ?? [];
  if (unused.length > 0) {
    const total = unused.reduce((n, u) => n + u.count, 0);
    throw new ReplayDivergedError(
      `replay: the run ended with ${plural(total, "recorded reply", "recorded replies")} unused ` +
      `(${unused.map((u) => `request ${shortDigest(u.digest)} x${u.count}`).join(", ")}); the run diverged from the recording`
    );
  }
  return {
    lines, decisions, fitnessByEpoch: result.fitnessByEpoch, stoppedReason: result.stoppedReason, bestSource, bestScore, modelCalls,
    unusedReplies: transport?.unused() ?? 0, failedRequests: tally.failed, coderRequests: tally.tried, git
  };
}

// ---------------------------------------------------------------------------------------------
// Git-branch population: one generation on a real repository in a temp directory.
// ---------------------------------------------------------------------------------------------

const CHECK_SCRIPT = (checks: string) => `// Exit 0 only when the version in argv[2] passes more checks than every other version on this branch.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
const CHECKS = ${checks};
const score = (file) => {
  const source = readFileSync(file, "utf8");
  try { runInNewContext("(" + source + "\\n)", {}, { timeout: 200 }); } catch { return 0; }
  return CHECKS.filter((c) => { try { return runInNewContext("(" + source + "\\n)(input)", { input: c.input }, { timeout: 200 }) === c.want; } catch { return false; } }).length;
};
const others = ["duration.js", ...(existsSync("candidates") ? readdirSync("candidates").map((f) => "candidates/" + f) : [])]
  .filter((f) => f !== process.argv[2]);
process.exit(score(process.argv[2]) > Math.max(...others.map(score)) ? 0 : 1);
`;

async function runGitGeneration(
  winner: string,
  loser: string | undefined,
  log: (line: string) => void,
  score: (source: string) => Score
): Promise<DemoResult["git"]> {
  const root = mkdtempSync(join(tmpdir(), "rsi-d-population-"));
  try {
    const repoDir = join(root, "repo");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repoDir, "-c", "user.name=demo", "-c", "user.email=demo@example.invalid", ...args], { encoding: "utf8" });
    execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
    writeFileSync(join(repoDir, "duration.js"), `${START_SOURCE}\n`);
    writeFileSync(join(repoDir, "check.mjs"), CHECK_SCRIPT(JSON.stringify(CHECKS)));
    git("add", "-A");
    git("commit", "-q", "-m", "seed: the start version");

    const verify = `"${process.execPath}" check.mjs`;
    const traits: Record<string, CapabilityArtifact> = {
      winner: { files: [{ path: "candidates/winner.js", content: `${winner}\n` }], verifyCommand: `${verify} candidates/winner.js` },
      ...(loser === undefined ? {} : {
        discarded: { files: [{ path: "candidates/discarded.js", content: `${loser}\n` }], verifyCommand: `${verify} candidates/discarded.js` }
      })
    };
    const store = createGitBranchStore({ repoDir, worktreeRoot: join(root, "worktrees"), resolveCapability: { resolve: (id) => traits[id] } });
    const branchScore = (ref: string): number => {
      const dir = store.pathFor(ref) ?? repoDir;
      const files = ["duration.js", ...(existsSync(join(dir, "candidates")) ? readdirSync(join(dir, "candidates")).map((f) => `candidates/${f}`) : [])];
      return Math.max(...files.map((f) => score(readFileSync(join(dir, f), "utf8")).passed));
    };
    const result = await evolveBranchPopulation(
      [{ id: "main", agentType: "duration", branchRef: "main", genome: [], generation: 0 }],
      {
        generations: 2,
        carryingCapacity: 1,
        branchStore: store,
        mutate: () => Object.keys(traits),
        evaluator: { evaluate: (v) => ({ successRate: branchScore(v.branchRef) / CHECKS.length, sampleSize: CHECKS.length }) }
      }
    );
    const forked = [...store.dropped.entries()][0];
    if (forked === undefined) {
      log("git: no child branch was created");
      store.cleanup();
      return undefined;
    }
    {
      const [child, droppedHere] = forked;
      const committedFiles = git("show", "--name-only", "--format=", child).trim().split("\n").filter(Boolean);
      const committed = Object.keys(traits).filter((t) => !droppedHere.includes(t));
      log(`git: branch ${child} forked from main; committed [${committed.join(", ")}] (${committedFiles.join(", ") || "no files"}); dropped [${droppedHere.join(", ")}]${droppedHere.length > 0 ? " (its check did not pass)" : ""}`);
      log(`git: branch scores main ${branchScore("main")}/${CHECKS.length}, ${child} ${branchScore(child)}/${CHECKS.length}; survivor: ${result.population.map((v) => v.id).join(", ")}`);
      store.cleanup();
      return { committed, dropped: [...droppedHere], survivors: result.population.map((v) => v.id) };
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function parseMode(argv: readonly string[]): Mode {
  if (argv.includes("--live")) return "live";
  if (argv.includes("--replay")) return "replay";
  return "scripted";
}

/** `--pace=<ms>`: wait this long after each printed line, so a recording can be read. */
function paceOf(argv: readonly string[]): number {
  const arg = argv.find((a) => a.startsWith("--pace="));
  return arg === undefined ? 0 : Math.max(0, Number(arg.slice("--pace=".length)) || 0);
}

if (process.argv[1] === import.meta.filename) {
  const argv = process.argv.slice(2);
  const pace = paceOf(argv);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const log = (line: string) => {
    console.log(line);
    if (pace > 0) Atomics.wait(wait, 0, 0, pace);
  };
  try {
    const provider = argv.find((a) => a.startsWith("--provider="))?.slice("--provider=".length);
    if (provider !== undefined && provider !== "anthropic" && provider !== "openai-compatible") {
      throw new DemoSetupError(`--provider must be anthropic or openai-compatible, not ${provider}`);
    }
    if (argv.includes("--check-route")) {
      // Names the route --live would use, without calling it or printing any value.
      const kind = chooseRoute(provider);
      console.log(`route: ${kind}, model ${kind === "anthropic" ? ANTHROPIC_MODEL : process.env.OMEGA_MODEL}`);
    } else {
      const result = await runDemo({ mode: parseMode(argv), log, ...(provider === undefined ? {} : { provider }) });
      if (result.coderRequests > 0 && result.failedRequests === result.coderRequests) {
        console.log("every model request failed: check the route (the run above is not a model run)");
        process.exitCode = 1;
      }
    }
  } catch (error) {
    if (error instanceof DemoSetupError) {
      console.log(error.message);
      process.exitCode = 2;
    } else throw error;
  }
}
