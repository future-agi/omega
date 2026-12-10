// Test plumbing for examples/docs/_fixtures/support.json: builds each model route the provider matrix
// lists, runs it against its vendor's own wire format (wire replay, or a stand-in for Vertex AI's
// native Gemini endpoint), and reports what reached the wire. support.test.ts turns every assertion
// in support.json into one test that calls check() below, so a matrix cell cannot claim more than
// a test proves. Nothing here is shown on a page.
import { readFileSync } from "node:fs";
import {
  agent,
  chatCompletionsModel,
  createVertexGeminiProvider,
  createVertexGeminiStreamingProvider,
  echoModel,
  isStreamingModelProvider,
  runAgent,
  structuredResponsesModel,
  tool,
  type ContentPart,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import { installReplayFetch, markTestFetch, type RecordedRequest, type ReplayExchange } from "@omega/core/testing";
import { vendorEndpoint, vendorReply, type ReplyOptions, type Wire } from "../../../_shared/wire-builders.ts";

export type Expect = "yes" | "no" | "partial";

/** How to build one route: a `vendor:model` string, or one of the factories below. */
export interface RouteBuild {
  readonly prefix?: string;
  /** Variables a prefix route reads besides its key (Azure's endpoint), set for the run. */
  readonly env?: Readonly<Record<string, string>>;
  /** The key variable of a prefix route the built-in key table does not list (for the generator). */
  readonly keyEnv?: string;
  readonly factory?: "chatCompletionsModel" | "structuredResponsesModel" | "createVertexGeminiProvider"
    | "createVertexGeminiStreamingProvider" | "echoModel";
}

export interface SupportRoute {
  readonly id: string;
  readonly label: string;
  readonly build: RouteBuild;
  /** Another route this one is an alias of: the generator checks both probe the same. */
  readonly aliasOf?: string;
  /** The integration page for this route, relative to docs/public-docs. */
  readonly page?: string;
}

export interface SupportAssertion {
  readonly route: string;
  readonly capability: Capability;
  readonly expect: Expect;
  /** Shown in the matrix cell after the mark. */
  readonly note?: string;
  /** The request field the capability or option is sent as, for option pointers. */
  readonly wireField?: string;
  readonly test: { readonly file: string; readonly title: string };
}

export interface SupportFile {
  readonly about: string;
  readonly routes: readonly SupportRoute[];
  readonly assertions: readonly SupportAssertion[];
}

export const CAPABILITIES = [
  "tool-calls", "streaming", "usage", "output-cap", "temperature",
  "image-input", "file-input", "tool-result-images"
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const SUPPORT_FILE = "examples/docs/_fixtures/support.json";
export const SUPPORT: SupportFile = JSON.parse(
  readFileSync(new URL("../../../_fixtures/support.json", import.meta.url), "utf8")
) as SupportFile;

export const ANSWER = "27 + 15 = 42.";
export const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
export const PDF = "JVBERi0xLjQKJcOkw7zDtsOfCg==";
const PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 1 };
const VERTEX_COMPAT_URL =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions";
const VERTEX_NATIVE_BASE =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-3.5-flash";

/** One request as the route's endpoint received it. */
export interface WireRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface Observation {
  readonly wire: Wire | "vertex-native" | "none";
  readonly requests: readonly WireRequest[];
  readonly content: string;
  readonly usage: { readonly inputTokens?: number; readonly outputTokens?: number } | undefined;
  readonly deltas: number;
  readonly toolRan: boolean;
  readonly toolOutput: unknown;
  readonly error?: string;
  readonly streams: boolean;
}

export function routeById(id: string): SupportRoute {
  const route = SUPPORT.routes.find((candidate) => candidate.id === id);
  if (route === undefined) throw new Error(`support.json has no route '${id}'.`);
  return route;
}

/** The wire format and endpoint URL a route speaks. */
export function routeWire(route: SupportRoute): { wire: Observation["wire"]; url: string } {
  if (route.build.prefix !== undefined) {
    const endpoint = vendorEndpoint(route.build.prefix);
    return { wire: endpoint.wire, url: endpoint.url };
  }
  switch (route.build.factory) {
    case "chatCompletionsModel": return { wire: "chat-completions", url: "https://llm.internal.example/v1/chat/completions" };
    case "structuredResponsesModel": return { wire: "responses", url: "https://responses.internal.example/v1/responses" };
    case "createVertexGeminiProvider": return { wire: "chat-completions", url: VERTEX_COMPAT_URL };
    case "createVertexGeminiStreamingProvider": return { wire: "vertex-native", url: VERTEX_NATIVE_BASE };
    case "echoModel": return { wire: "none", url: "" };
    default: throw new Error(`Route '${route.id}' names no prefix and no known factory.`);
  }
}

/** Build the route's provider. Call it after the fetch stub is in place: providers keep their fetch. */
export function buildProvider(route: SupportRoute, nativeFetch?: typeof fetch): ModelProvider | undefined {
  if (route.build.prefix !== undefined) return undefined; // runAgent builds it from the model string
  const tokenSource = async () => "vertex-access-token";
  switch (route.build.factory) {
    case "chatCompletionsModel":
      return chatCompletionsModel({ baseUrl: "https://llm.internal.example/v1", model: "qwen2.5-7b-instruct" });
    case "structuredResponsesModel":
      return structuredResponsesModel({ baseUrl: "https://responses.internal.example/v1", model: "qwen2.5-7b-instruct" });
    case "createVertexGeminiProvider":
      return createVertexGeminiProvider({ project: "my-project", location: "global", model: "gemini-3.5-flash", tokenSource });
    case "createVertexGeminiStreamingProvider":
      return createVertexGeminiStreamingProvider({
        project: "my-project", location: "global", model: "gemini-3.5-flash", tokenSource,
        ...(nativeFetch !== undefined ? { fetch: nativeFetch } : {})
      });
    case "echoModel":
      return echoModel();
    default:
      throw new Error(`Route '${route.id}' names no known factory.`);
  }
}

/** The model id of a route: the prefix string, or the built provider's id. */
function modelOf(route: SupportRoute, provider: ModelProvider | undefined): string {
  return route.build.prefix ?? provider!.id;
}

/** A reply in the wire format `wire`, built with the shared wire builders. */
function replyFor(wire: Wire, options: ReplyOptions) {
  const probe = wire === "responses" ? "openai:m" : wire === "anthropic-messages" ? "anthropic:m" : "groq:m";
  return vendorReply(probe, options);
}

type Turn = { readonly text: string } | { readonly call: { readonly name: string; readonly args: Record<string, unknown> } };

/**
 * A stand-in for Vertex AI's native Gemini endpoint: JSON for generateContent, SSE for the stream. It is marked
 * as a test's stand-in, so a provider built with no `fetch` while it is globalThis.fetch calls it.
 */
export function nativeGeminiFetch(turns: readonly Turn[], requests: WireRequest[]): typeof fetch {
  return markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = key === "authorization" ? "<redacted>" : value; });
    requests.push({ url, headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const turn = turns[requests.length - 1];
    if (turn === undefined) return new Response(JSON.stringify({ error: "no scripted turn" }), { status: 500 });
    const usageMetadata = { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 };
    const chunks = "text" in turn
      ? [turn.text.slice(0, 7), turn.text.slice(7)].map((text, index, all) => ({
          candidates: [{ content: { role: "model", parts: [{ text }] }, ...(index === all.length - 1 ? { finishReason: "STOP" } : {}) }],
          ...(index === all.length - 1 ? { usageMetadata } : {})
        }))
      : [{
          candidates: [{ content: { role: "model", parts: [{ functionCall: { name: turn.call.name, args: turn.call.args } }] }, finishReason: "STOP" }],
          usageMetadata
        }];
    if (url.endsWith(":streamGenerateContent?alt=sse")) {
      const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    const whole = { candidates: [{ ...chunks.at(-1)!.candidates[0], content: { role: "model", parts: "text" in turn ? [{ text: turn.text }] : chunks[0]!.candidates[0]!.content.parts } }], usageMetadata };
    return new Response(JSON.stringify(whole), { headers: { "content-type": "application/json" } });
  }) as typeof fetch);
}

interface Scenario {
  readonly input: string | ContentPart[];
  readonly turns: readonly Turn[];
  readonly withTool?: "add" | "screenshot";
  readonly temperature?: number;
  readonly budget?: boolean;
}

/** Run one scenario on one route and report what the endpoint received. */
export async function observe(route: SupportRoute, scenario: Scenario): Promise<Observation> {
  const { wire, url } = routeWire(route);
  let toolRan = false;
  let toolOutput: unknown;
  const screenshot = tool({
    name: "take_screenshot",
    description: "A screenshot of the status dashboard.",
    execute: (_input, context) => {
      toolRan = true;
      const sent = context.emitMedia?.([{ type: "image", mimeType: "image/png", data: PIXEL }]);
      const output = { captured: sent?.accepted === true };
      toolOutput = output;
      return output;
    }
  });
  const counted = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => {
      toolRan = true;
      const output = { sum: a + b };
      toolOutput = output;
      return output;
    }
  });
  const tools = scenario.withTool === "add" ? [counted] : scenario.withTool === "screenshot" ? [screenshot] : [];

  const nativeRequests: WireRequest[] = [];
  const replay = wire === "vertex-native" || wire === "none"
    ? undefined
    : installReplayFetch({
        exchanges: scenario.turns.map((turn, index): ReplayExchange => ({
          request: { method: "POST", url },
          response: replyFor(wire, "text" in turn
            ? { id: String(index + 1), text: turn.text }
            : { id: String(index + 1), toolCalls: [{ id: `call_0${index + 1}`, name: turn.call.name, arguments: turn.call.args }] })
        }))
      });
  let deltas = 0;
  let error: string | undefined;
  let content = "";
  let usage: Observation["usage"];
  let provider: ModelProvider | undefined;
  const savedEnv = Object.fromEntries(Object.keys(route.build.env ?? {}).map((name) => [name, process.env[name]]));
  Object.assign(process.env, route.build.env ?? {});
  try {
    provider = buildProvider(route, wire === "vertex-native" ? nativeGeminiFetch(scenario.turns, nativeRequests) : undefined);
    const model = modelOf(route, provider);
    const base = agent({ name: "Probe", instructions: "Use the tools you are given.", model, tools });
    const probe = scenario.temperature === undefined ? base : { ...base, spec: { ...base.spec, temperature: scenario.temperature } };
    const result = await runAgent(probe, scenario.input, {
      ...(provider !== undefined ? { providers: [provider] } : {}),
      ...(scenario.budget ? { spendBudget: { maxRunTokens: 1_000_000, reserveOutputTokens: 512, priceTable: { [model]: PRICE } } } : {}),
      run: { onModelStreamEvent: (event: ModelStreamEvent) => { if (event.kind === "model.stream.delta") deltas += 1; } }
    });
    content = String(result.content);
    usage = result.usage;
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    replay?.restore();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  const requests: WireRequest[] = replay !== undefined
    ? replay.requests.map((request: RecordedRequest) => ({ url: request.url, headers: request.headers, body: request.body }))
    : nativeRequests;
  if (error === undefined && replay !== undefined) replay.assertDone();
  return {
    wire, requests, content, usage, deltas, toolRan, toolOutput,
    streams: provider !== undefined ? isStreamingModelProvider(provider) : true,
    ...(error !== undefined ? { error } : {})
  };
}

/** A whole ModelRequest with one user message, for calling a provider's generate() directly. */
export function userRequest(text: string, maxOutputTokens?: number): ModelRequest {
  return {
    agent: { id: "probe", name: "Probe", instructions: "Answer briefly.", model: "probe" },
    messages: [{ role: "user", content: text }],
    tools: [],
    modalities: ["text"],
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {})
  };
}

const toolTurns: Turn[] = [{ call: { name: "add", args: { a: 27, b: 15 } } }, { text: ANSWER }];
const memo = new Map<string, Promise<Observation>>();

/** The tool-calling run every route shares (tool calls, streaming and usage read it). */
export function toolRun(route: SupportRoute): Promise<Observation> {
  if (!memo.has(route.id)) memo.set(route.id, observe(route, { input: "What is 27 + 15?", turns: toolTurns, withTool: "add" }));
  return memo.get(route.id)!;
}

const body = (observation: Observation, index = 0) => JSON.stringify(observation.requests[index]?.body ?? {});

/** The field a route's endpoint reads the output cap from. */
export function capField(observation: Observation): unknown {
  const first = observation.requests[0]?.body ?? {};
  if (observation.wire === "responses") return first.max_output_tokens;
  if (observation.wire === "vertex-native") return (first.generationConfig as Record<string, unknown> | undefined)?.maxOutputTokens;
  // Azure sends the cap as max_completion_tokens, the field its reasoning models require.
  return first.max_completion_tokens ?? first.max_tokens;
}

/** The request field each capability is sent as, per wire format. */
export function temperatureField(observation: Observation): unknown {
  const first = observation.requests[0]?.body ?? {};
  if (observation.wire === "vertex-native") return (first.generationConfig as Record<string, unknown> | undefined)?.temperature;
  return first.temperature;
}

/**
 * Check one assertion: returns the problems, empty when the route does what support.json says.
 * Every capability has a "yes" check, and the "no" or "partial" check that the matrix can show.
 */
export async function check(assertion: SupportAssertion): Promise<string[]> {
  const route = routeById(assertion.route);
  const problems: string[] = [];
  const want = (ok: boolean, message: string) => { if (!ok) problems.push(message); };
  const key = `${assertion.capability}:${assertion.expect}`;
  switch (key) {
    case "tool-calls:yes": {
      const run = await toolRun(route);
      want(run.error === undefined, `the run failed: ${run.error}`);
      want(run.toolRan, "the tool never ran");
      want(run.content === ANSWER, `the answer was ${JSON.stringify(run.content)}`);
      want(run.requests.length === 2 && body(run, 1).includes("42"), "the tool result did not reach the second request");
      break;
    }
    case "tool-calls:no": {
      const run = await observe(route, { input: "What is 27 + 15?", turns: [], withTool: "add" });
      want(run.error === undefined && !run.toolRan, "the route called a tool");
      break;
    }
    case "streaming:yes": {
      const run = await toolRun(route);
      want(run.streams, "the provider has no stream()");
      const streamed = run.wire === "vertex-native"
        ? run.requests.every((request) => request.url.endsWith(":streamGenerateContent?alt=sse"))
        : run.requests.every((request) => request.body.stream === true);
      want(streamed, "a request was not sent as a stream");
      want(run.deltas >= 2, `only ${run.deltas} text delta event(s) arrived`);
      break;
    }
    case "streaming:no": {
      const run = await observe(route, { input: "Say hello.", turns: [] });
      want(!run.streams, "the provider has stream()");
      // Without stream() the runtime still gives the callback the whole answer as one synthetic delta.
      want(run.deltas <= 1, `${run.deltas} text delta events arrived, more than the one synthetic delta`);
      break;
    }
    case "usage:yes": {
      const run = await toolRun(route);
      want(run.usage?.inputTokens === 100 && run.usage?.outputTokens === 20, `usage was ${JSON.stringify(run.usage)}, expected 100 in and 20 out over two calls`);
      break;
    }
    case "usage:no": {
      const run = await observe(route, { input: "Say hello.", turns: [] });
      want(!(run.usage?.inputTokens) && !(run.usage?.outputTokens), `usage was ${JSON.stringify(run.usage)}`);
      break;
    }
    case "output-cap:yes": {
      if (route.build.factory === "echoModel") {
        const reply = await echoModel().generate(userRequest("a long question", 2));
        want(reply.content.length < "Echo: a long question".length, `echo returned ${JSON.stringify(reply.content)} under a cap of 2`);
        break;
      }
      const run = await observe(route, { input: "Say hello.", turns: [{ text: "Hello." }], budget: true });
      want(run.error === undefined, `the run failed: ${run.error}`);
      want(capField(run) === 512, `the output cap on the wire was ${JSON.stringify(capField(run))}, expected 512`);
      break;
    }
    case "temperature:yes": {
      const run = await observe(route, { input: "Say hello.", turns: [{ text: "Hello." }], temperature: 0.2 });
      want(temperatureField(run) === 0.2, `temperature on the wire was ${JSON.stringify(temperatureField(run))}`);
      break;
    }
    case "image-input:yes":
    case "image-input:no": {
      const input: ContentPart[] = [{ type: "text", text: "What is in this picture?" }, { type: "image", mimeType: "image/png", data: PIXEL }];
      const run = await observe(route, { input, turns: assertion.expect === "yes" ? [{ text: "A dot." }] : [] });
      if (assertion.expect === "yes") want(run.error === undefined && body(run).includes(PIXEL), `the image did not reach the wire (${run.error ?? "no error"})`);
      else want(/does not support required modalities: image/.test(run.error ?? ""), `expected a refusal before the call, got ${run.error ?? "a run"}`);
      break;
    }
    case "file-input:yes":
    case "file-input:partial":
    case "file-input:no": {
      const input: ContentPart[] = [{ type: "text", text: "Summarise this file." }, { type: "file", mimeType: "application/pdf", data: PDF }];
      const run = await observe(route, { input, turns: assertion.expect === "no" ? [] : [{ text: "A short PDF." }] });
      if (assertion.expect === "yes") want(run.error === undefined && body(run).includes(PDF), `the file did not reach the wire (${run.error ?? "no error"})`);
      else if (assertion.expect === "partial") {
        want(run.error === undefined && !body(run).includes(PDF), "the file's bytes reached the wire");
        want(body(run).includes("[file:application/pdf]"), "the file's text label did not reach the wire");
      } else want(/does not support required modalities: file/.test(run.error ?? ""), `expected a refusal before the call, got ${run.error ?? "a run"}`);
      break;
    }
    case "tool-result-images:yes":
    case "tool-result-images:no": {
      const turns: Turn[] = [{ call: { name: "take_screenshot", args: {} } }, { text: "The dashboard is green." }];
      const run = await observe(route, { input: "Is the dashboard green?", turns, withTool: "screenshot" });
      want(run.error === undefined, `the run failed: ${run.error}`);
      if (assertion.expect === "yes") want(body(run, 1).includes(PIXEL), "the tool's image did not reach the second request");
      else want(run.requests.every((_request, index) => !body(run, index).includes(PIXEL)), "the tool's image reached the wire");
      break;
    }
    default:
      problems.push(`support.test.ts has no check for ${assertion.capability} = ${assertion.expect}`);
  }
  return problems;
}
