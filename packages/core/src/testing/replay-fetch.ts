/**
 * Wire replay: run a vendor's real provider code with no key and no network.
 *
 * A provider takes its `fetch` when it is built: `createProviderFromModel(spec, { fetch })` takes one
 * explicitly, and a provider built without one captures `globalThis.fetch` (Vertex AI's `vertex:` and
 * `vertex-maas:` providers do only when that is a replay like this one or a stand-in marked with
 * `markTestFetch`, and otherwise use Omega's own transport). A replay answers each request
 * with the next recorded exchange, in order: it checks the method and URL, checks what the model was
 * shown against the exchange's `expect`, and answers with the recorded body (the event stream when the
 * provider asked for one, the JSON body otherwise). The provider parses those bytes with the same code it
 * uses in production.
 *
 * An unmarked replacement of `globalThis.fetch`, such as a tracing wrapper, is not used for Vertex AI's
 * model calls: they keep the transport, which has no 300 s limit on a silent response. Every replay and
 * guard in `@omega/core/testing` is marked, whenever it is installed (a setup file or an `--import`
 * preload included).
 *
 *     const { result, requests } = await withReplay(fixture, () => runAgent(spec, "hi"));
 *
 * `withReplay` fails the test when a request did not match or when an exchange was never used, even if
 * the run swallowed the error. Requests to loopback pass through to the real `fetch`.
 */
import { AssertionError } from "node:assert";
import { readFileSync } from "node:fs";
import { isLoopbackHost } from "./network-guard.js";
import { markOfflineTestFetch } from "../test-fetch-mark.js";

/** One server-sent event of a recorded stream. */
export interface SseEvent {
  /** The `event:` line. OpenAI's Responses API and Anthropic send one; Chat Completions does not. */
  readonly event?: string;
  /** The `data:` payload: an object is sent as JSON, a string (such as `[DONE]`) as it is. */
  readonly data: unknown;
}

/** What a request must show the model. Every field is optional; the checks are exact where named. */
export interface ReplayExpectation {
  /** The `model` field of the request body. */
  readonly model?: string;
  /** Whether the provider asked for an event stream. */
  readonly stream?: boolean;
  /** The tool names offered to the model, in order. `[]` means none. */
  readonly tools?: readonly string[];
  /** The system prompt (Responses `instructions` or the first `developer` messages, Anthropic `system`, Chat Completions system turns). */
  readonly system?: string;
  /** Each string must appear in some user message. */
  readonly userIncludes?: readonly string[];
  /** Each string must appear in some tool result sent back to the model. */
  readonly toolResultIncludes?: readonly string[];
  /** Top-level body fields that must equal these values, such as `{ "temperature": 0.2 }`. */
  readonly body?: Readonly<Record<string, unknown>>;
}

/** The recorded answer to one request. */
export interface ReplayResponse {
  /**
   * The HTTP status.
   *
   * @default 200
   */
  readonly status?: number;
  /** Extra response headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The non-streaming body, and the body of every error status. */
  readonly json?: unknown;
  /** The event stream, used when the request asked for `stream: true`. */
  readonly sse?: readonly SseEvent[];
}

/** One recorded request and its answer. */
export interface ReplayExchange {
  /**
   * The request the provider must make: `method` (default `POST`), the `url` (compared by origin and path)
   * and what it must show the model.
   */
  readonly request: { readonly method?: string; readonly url: string; readonly expect?: ReplayExpectation };
  /** What the replay answers with. */
  readonly response: ReplayResponse;
}

/** A recorded conversation with a vendor: its exchanges, in order. */
export interface ReplayFixture {
  /** What the fixture records, for people reading it. */
  readonly description?: string;
  /** The exchanges, in the order the run makes its requests. */
  readonly exchanges: readonly ReplayExchange[];
}

/** What the model was shown on one request, the same shape for every wire format. */
export interface ModelRequestView {
  /** The wire format the request used. */
  readonly wire: "responses" | "chat-completions" | "anthropic-messages";
  /** The `model` field of the request body. */
  readonly model: string;
  /** Whether the provider asked for an event stream. */
  readonly stream: boolean;
  /** The system prompt. */
  readonly system: string;
  /** The tool names offered, in order. */
  readonly tools: readonly string[];
  /** The conversation's messages other than the system prompt and tool results, as text. */
  readonly messages: readonly { readonly role: string; readonly text: string }[];
  /** The tool results sent back to the model. */
  readonly toolResults: readonly { readonly callId: string; readonly output: string }[];
}

/** One request a replay answered. */
export interface RecordedRequest {
  /** The HTTP method. */
  readonly method: string;
  /** The URL as the provider sent it. */
  readonly url: string;
  /** Request headers. A non-empty `authorization`, `x-api-key`, `api-key` or `x-goog-api-key` value reads `<redacted>`. */
  readonly headers: Readonly<Record<string, string>>;
  /** The parsed JSON body. */
  readonly body: Readonly<Record<string, unknown>>;
  /** What the model was shown. */
  readonly view: ModelRequestView;
}

/** A replay `fetch` that has not been installed anywhere: pass `fetch` to a provider. */
export interface ReplayFetch {
  /** Pass this as `createProviderFromModel(spec, { fetch })`, or install it as `globalThis.fetch`. */
  readonly fetch: typeof fetch;
  /** Every request the replay answered, in order. */
  readonly requests: readonly RecordedRequest[];
  /** Every request that did not match its exchange, as a sentence. */
  readonly failures: readonly string[];
  /** Throw if any request failed to match, or if an exchange was never requested. */
  assertDone(): void;
}

/** A replay installed as `globalThis.fetch` by {@link installReplayFetch}. */
export interface ReplayHandle {
  /** Every request the replay answered, in order. */
  readonly requests: readonly RecordedRequest[];
  /** Every request that did not match its exchange, as a sentence. */
  readonly failures: readonly string[];
  /** Put back the `fetch` that was installed before. */
  restore(): void;
  /** Throw if any request failed to match, or if an exchange was never requested. */
  assertDone(): void;
}

/** Options for {@link createReplayFetch}. */
export interface CreateReplayFetchOptions {
  /**
   * Where loopback requests go: the replay answers vendor hosts only.
   *
   * @default globalThis.fetch when the replay is created
   */
  readonly passthrough?: typeof fetch;
}

const SECRET_HEADERS = new Set(["authorization", "x-api-key", "api-key", "x-goog-api-key"]);

/**
 * Request `n`, whose body text is `raw`, as both replays record it: a non-empty credential header reads
 * `<redacted>`, and `problem` says so when the body is not JSON. Synchronous, so `n` stays unique.
 */
export function recordReplayRequest(input: string | URL | Request, init: RequestInit | undefined, raw: string, n: number):
  Omit<RecordedRequest, "view"> & { readonly problem?: string } {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headers: Record<string, string> = {};
  new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((value, key) => {
    headers[key] = SECRET_HEADERS.has(key) && value.length > 0 ? "<redacted>" : value;
  });
  try {
    return { method, url, headers, body: raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {} };
  } catch {
    return { method, url, headers, body: {}, problem: `request ${n} (${method} ${url}) has a body that is not JSON: ${raw.slice(0, 120)}` };
  }
}

/** Read a replay fixture from a JSON file. Throws when it has no exchanges. */
export function loadReplayFixture(path: string | URL): ReplayFixture {
  const fixture = JSON.parse(readFileSync(path, "utf8")) as ReplayFixture;
  if (!Array.isArray(fixture.exchanges) || fixture.exchanges.length === 0) {
    throw new Error(`Fixture ${String(path)} has no exchanges.`);
  }
  return fixture;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(text).filter((part) => part.length > 0).join("\n");
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if ("content" in record) return text(record.content);
    return "";
  }
  return value === undefined || value === null ? "" : JSON.stringify(value);
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object") : [];
}

/** What the model was shown on one request, read from a body in any of the three wire formats. */
export function viewRequest(url: string, body: Readonly<Record<string, unknown>>): ModelRequestView {
  const path = new URL(url).pathname;
  const base = { model: String(body.model ?? ""), stream: body.stream === true };
  const messages: { role: string; text: string }[] = [];
  const toolResults: { callId: string; output: string }[] = [];
  if (path.endsWith("/responses")) {
    for (const item of responsesPrompt(url, body).input) {
      if (item.type === "function_call_output") toolResults.push({ callId: String(item.call_id), output: text(item.output) });
      else if (typeof item.role === "string") messages.push({ role: item.role, text: text(item.content) });
    }
    const tools = list(body.tools).map((tool) => String(tool.name));
    return { wire: "responses", ...base, system: responsesPrompt(url, body).system, tools, messages, toolResults };
  }
  if (path.endsWith("/chat/completions")) {
    const system: string[] = [];
    for (const message of list(body.messages)) {
      if (message.role === "system") system.push(text(message.content));
      else if (message.role === "tool") toolResults.push({ callId: String(message.tool_call_id), output: text(message.content) });
      else messages.push({ role: String(message.role), text: text(message.content) });
    }
    const tools = list(body.tools).map((tool) => String((tool.function as Record<string, unknown> | undefined)?.name));
    return { wire: "chat-completions", ...base, system: system.join("\n"), tools, messages, toolResults };
  }
  if (path.endsWith("/v1/messages")) {
    for (const message of list(body.messages)) {
      const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : list(message.content);
      for (const block of blocks.filter((b) => b.type === "tool_result")) {
        toolResults.push({ callId: String((block as Record<string, unknown>).tool_use_id), output: text((block as Record<string, unknown>).content) });
      }
      const said = text(blocks.filter((b) => b.type === "text"));
      if (said.length > 0) messages.push({ role: String(message.role), text: said });
    }
    const tools = list(body.tools).map((tool) => String(tool.name));
    return { wire: "anthropic-messages", ...base, system: text(body.system), tools, messages, toolResults };
  }
  throw new Error(`Replay cannot read ${url}: the path is not /responses, /chat/completions or /v1/messages.`);
}

/** The differences between a request and its exchange's `expect`, as sentences. */
export function expectationProblems(view: ModelRequestView, body: Readonly<Record<string, unknown>>, expect: ReplayExpectation): string[] {
  const problems: string[] = [];
  const show = (value: unknown) => JSON.stringify(value);
  if (expect.model !== undefined && view.model !== expect.model) problems.push(`model was ${show(view.model)}, expected ${show(expect.model)}`);
  if (expect.stream !== undefined && view.stream !== expect.stream) problems.push(`stream was ${view.stream}, expected ${expect.stream}`);
  if (expect.tools !== undefined && show(view.tools) !== show(expect.tools)) problems.push(`tools were ${show(view.tools)}, expected ${show(expect.tools)}`);
  if (expect.system !== undefined && view.system !== expect.system) problems.push(`system prompt was ${show(view.system)}, expected ${show(expect.system)}`);
  for (const needle of expect.userIncludes ?? []) {
    if (!view.messages.some((m) => m.role === "user" && m.text.includes(needle))) problems.push(`no user message contains ${show(needle)}`);
  }
  for (const needle of expect.toolResultIncludes ?? []) {
    if (!view.toolResults.some((r) => r.output.includes(needle))) problems.push(`no tool result contains ${show(needle)}`);
  }
  for (const [key, value] of Object.entries(expect.body ?? {})) {
    if (show(body[key]) !== show(value)) problems.push(`body.${key} was ${show(body[key])}, expected ${show(value)}`);
  }
  return problems;
}

/** The text of an event stream, one `event:`/`data:` block per event. */
export function eventStreamText(events: readonly SseEvent[]): string {
  return events
    .map((e) => `${e.event !== undefined ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
    .join("");
}

function respond(response: ReplayResponse, stream: boolean): Response | string {
  const status = response.status ?? 200;
  if (stream && status < 400) {
    if (response.sse === undefined) return "the provider asked for a stream, but the exchange has no `sse` body";
    return new Response(eventStreamText(response.sse), { status, headers: { "content-type": "text/event-stream", ...response.headers } });
  }
  if (response.json === undefined) return "the provider asked for a JSON body, but the exchange has no `json` body";
  return new Response(JSON.stringify(response.json), { status, headers: { "content-type": "application/json", ...response.headers } });
}

const FIXTURE_SHAPES =
  "Pass a ReplayFixture { exchanges: [...] } or an array of them: wrap a list of exchanges as { exchanges }, and read a fixture file with loadReplayFixture(path).";

/** What is wrong with `value` as a fixture, as the end of a sentence, or undefined when it is one. */
function fixtureProblem(value: unknown, label: string): string | undefined {
  if (typeof value === "string") {
    return (
      `${label} is the string ${JSON.stringify(value)}, not a fixture object ` +
      "(a fixture name is not resolved here)"
    );
  }
  if (value === null || typeof value !== "object") return `${label} is ${value === null ? "null" : typeof value}`;
  const { exchanges } = value as { readonly exchanges?: unknown };
  if (!Array.isArray(exchanges)) return "request" in value ? `${label} is an exchange, not a fixture` : `${label} has no exchanges array`;
  const bad = exchanges.findIndex((exchange: unknown) => typeof (exchange as { request?: { url?: unknown } } | null)?.request?.url !== "string");
  return bad < 0 ? undefined : `${label}.exchanges[${bad}] has no request.url`;
}

/**
 * `fixtures` as a list. A JavaScript caller gets no type error, so a wrong shape (an array of exchanges,
 * one exchange, a fixture's name) throws a TypeError here instead of failing as a missing exchange later.
 */
function fixtureList(fixtures: unknown): readonly ReplayFixture[] {
  const list: readonly unknown[] = Array.isArray(fixtures) ? fixtures : [fixtures];
  list.forEach((fixture, index) => {
    const problem = fixtureProblem(fixture, Array.isArray(fixtures) ? `fixtures[${index}]` : "fixtures");
    if (problem !== undefined) throw new TypeError(`Wire replay: ${problem}. ${FIXTURE_SHAPES}`);
  });
  return list as readonly ReplayFixture[];
}

/**
 * A `fetch` that answers each request with the next recorded exchange, in order, checking what the model
 * was shown. It changes no globals: pass `replay.fetch` to the provider, run, then call `assertDone()`.
 * Throws a TypeError when `fixtures` is not a fixture or an array of them.
 */
export function createReplayFetch(fixtures: ReplayFixture | readonly ReplayFixture[], options: CreateReplayFetchOptions = {}): ReplayFetch {
  const exchanges = fixtureList(fixtures).flatMap((fixture) => fixture.exchanges);
  const passthrough = options.passthrough ?? globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const failures: string[] = [];

  const fail = (message: string): never => {
    failures.push(message);
    throw new AssertionError({ message: `Wire replay: ${message}` });
  };

  const replayFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (isLoopbackHost(new URL(url).hostname)) return passthrough(input, init);
    const raw = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.text() : "";
    const n = requests.length + 1;
    const { method, headers, body, problem } = recordReplayRequest(input, init, raw, n);
    const exchange = exchanges[n - 1];
    if (exchange === undefined) return fail(`the run made request ${n} (${method} ${url}), but the fixture has ${exchanges.length} exchange(s)`);
    const expectedUrl = new URL(exchange.request.url);
    const actualUrl = new URL(url);
    const expectedMethod = (exchange.request.method ?? "POST").toUpperCase();
    if (method !== expectedMethod || actualUrl.origin + actualUrl.pathname !== expectedUrl.origin + expectedUrl.pathname) {
      return fail(`request ${n} was ${method} ${url}; exchange ${n} expects ${expectedMethod} ${exchange.request.url}`);
    }
    if (problem !== undefined) return fail(problem);
    const view = viewRequest(url, body);
    requests.push({ method, url, headers, body, view });
    const problems = exchange.request.expect === undefined ? [] : expectationProblems(view, body, exchange.request.expect);
    if (problems.length > 0) return fail(`request ${n} (${view.wire}): ${problems.join("; ")}`);
    const response = respond(exchange.response, view.stream);
    return typeof response === "string" ? fail(`exchange ${n}: ${response}`) : response;
  };

  return {
    // Marked as an offline replay, so a provider built with no `fetch` while this is installed as globalThis.fetch calls it,
    // without the stand-in warning (test-fetch-mark.ts).
    fetch: markOfflineTestFetch(replayFetch as typeof fetch),
    requests,
    failures,
    assertDone() {
      if (failures.length > 0) throw new AssertionError({ message: `Wire replay failed:\n- ${failures.join("\n- ")}` });
      if (requests.length !== exchanges.length) {
        throw new AssertionError({
          message: `Wire replay: the fixture has ${exchanges.length} exchange(s), but the run made ${requests.length} request(s).`
        });
      }
    }
  };
}

/**
 * Replace `globalThis.fetch` with the replay of `fixtures`, in order. Call `restore()` when done. A
 * provider built while it is installed captures the replay; one built before keeps the real `fetch`.
 */
export function installReplayFetch(...fixtures: readonly ReplayFixture[]): ReplayHandle {
  const previous = globalThis.fetch;
  const replay = createReplayFetch(fixtures, { passthrough: previous });
  let restored = false;
  globalThis.fetch = replay.fetch;
  return {
    requests: replay.requests,
    failures: replay.failures,
    restore() {
      if (!restored) globalThis.fetch = previous;
      restored = true;
    },
    assertDone: () => replay.assertDone()
  };
}

/**
 * Run `run` with `globalThis.fetch` replaced by the replay of `fixtures`, then restore `fetch` and check
 * that every exchange was used and every request matched. Returns the run's result and the requests.
 * Build providers inside `run`: a provider built earlier keeps the `fetch` it captured.
 */
export async function withReplay<T>(
  fixtures: ReplayFixture | readonly ReplayFixture[],
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  // Checked against what the caller passed, so the TypeError names `fixtures` the way they wrote it.
  const handle = installReplayFetch(...fixtureList(fixtures));
  let result: T;
  try {
    result = await run();
  } catch (error) {
    handle.restore();
    // A replay mismatch explains the failure better than the provider's error about it. Otherwise the
    // run's own error is the answer: a 401 fixture, or a provider built before the replay began.
    if (handle.failures.length > 0) handle.assertDone();
    throw error;
  }
  handle.restore();
  handle.assertDone();
  return { result, requests: handle.requests };
}

/**
 * The system prompt of a Responses request and the rest of its input. GPT-6.2 and later get the system prompt as the
 * developer messages at the start of `input`, and a fixed sentence as `instructions`.
 */
function responsesPrompt(url: string, body: Readonly<Record<string, unknown>>): { readonly system: string; readonly input: readonly Record<string, unknown>[] } {
  const input = list(body.input);
  const system = text(body.instructions);
  const promptInInput = defaultCacheSystemInInput(url.slice(0, url.lastIndexOf("/responses")), String(body.model ?? ""));
  // With `cacheSystemInInput: true` a chained request carries only what is new: its system prompt is in an earlier one.
  if (!promptInInput || system !== SYSTEM_IN_INPUT_INSTRUCTIONS || body.previous_response_id !== undefined) return { system, input };
  const start = input.findIndex((item) => item.role !== "developer");
  const prompt = start === -1 ? input : input.slice(0, start);
  if (prompt.length === 0) return { system, input };
  return { system: prompt.map((item) => text(item.content)).join("\n\n"), input: input.slice(prompt.length) };
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { defaultCacheSystemInInput, SYSTEM_IN_INPUT_INSTRUCTIONS } from "../openai-responses-state.js";
