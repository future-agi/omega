// The live smoke every hosted-model page shares: one structured run that must call a tool and then
// answer in a JSON shape. A `*.live.test.ts` file runs it against the vendor when its credentials are
// set and records the wire; a `*-live-output.ts` script replays that recording with no key and no
// network, so a page can show what the vendor really sent back.
//
//   live:    node --import tsx --test examples/docs/integrations/models/live/<vendor>.live.test.ts
//   record:  OMEGA_LIVE_RECORD=1 <the live command>   (writes live/fixtures/<vendor>.json)
//
// The docs runner (`scripts/docs/run-snippets.mjs`, which CI runs) always skips the live half, even
// with the credentials set; see `liveGate`.
import { readFileSync, writeFileSync } from "node:fs";
import { agent, createOmega, jsonObjectOutput, tool, type ModelProvider } from "@omega/core";

type Json = Record<string, unknown>;

/** One request and the reply the vendor sent, as the recording fetch saw them. */
export interface Exchange {
  readonly method: string;
  readonly url: string;
  readonly body: Json;
  readonly status: number;
  readonly contentType: string;
  readonly reply: string;
  /** `"base64"` when `reply` holds a binary body (an AWS event stream), which text cannot carry. */
  readonly encoding?: "base64";
}

/** A recorded live run: when it ran, against which model, and every exchange in order. */
export interface Recording {
  readonly recordedAt: string;
  readonly model: string;
  readonly exchanges: readonly Exchange[];
}

/** The question, the tool and the answer shape every vendor gets. */
export const QUESTION = "What is 27 + 15? Use the add tool.";
export const INSTRUCTIONS = "Call the add tool once, then answer with the sum and one short sentence.";

const bodyOf = (init: RequestInit | undefined): Json => {
  if (typeof init?.body !== "string") return {};
  try {
    return JSON.parse(init.body) as Json;
  } catch {
    return {};
  }
};

/**
 * A `fetch` that sends every request through `inner` and keeps a copy of the request body and the
 * reply's bytes. `redact` rewrites each URL and reply before it is kept (project ids, for example).
 */
export function recordingFetch(inner: typeof fetch, redact: (text: string) => string = (text) => text) {
  const exchanges: Exchange[] = [];
  const wrapped: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const response = await inner(input, init);
    const binary = /eventstream|octet-stream/i.test(response.headers.get("content-type") ?? "");
    // A binary body (Bedrock's event stream) must reach the provider byte for byte: reading it as text corrupts it.
    const bytes = binary ? new Uint8Array(await response.arrayBuffer()) : undefined;
    const reply = bytes !== undefined ? Buffer.from(bytes).toString("base64") : await response.text();
    exchanges.push({
      method: init?.method ?? "GET",
      url: redact(url),
      body: JSON.parse(redact(JSON.stringify(bodyOf(init)))) as Json,
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      reply: bytes !== undefined ? reply : redact(reply),
      ...(bytes !== undefined ? { encoding: "base64" as const } : {})
    });
    return new Response(bytes ?? reply, { status: response.status, headers: response.headers });
  };
  return { fetch: wrapped, exchanges };
}

/**
 * A `fetch` that answers from a recording, in order, and fails on a request the recording does not
 * have. `rewrite` maps a live URL to the recorded one (the project id, for example).
 */
export function replayFetch(recording: Recording, rewrite: (url: string) => string = (url) => url) {
  let next = 0;
  const replayed: typeof fetch = async (input, init) => {
    const url = rewrite(input instanceof Request ? input.url : String(input));
    const exchange = recording.exchanges[next];
    if (exchange === undefined) throw new Error(`replay: no recorded exchange left for ${url}`);
    if (exchange.url !== url || exchange.method !== (init?.method ?? "GET")) {
      throw new Error(`replay: expected ${exchange.method} ${exchange.url}, got ${init?.method ?? "GET"} ${url}`);
    }
    next += 1;
    const body = exchange.encoding === "base64" ? new Uint8Array(Buffer.from(exchange.reply, "base64")) : exchange.reply;
    return new Response(body, { status: exchange.status, headers: { "content-type": exchange.contentType } });
  };
  return { fetch: replayed, used: () => next };
}

export interface SmokeResult {
  readonly value: { sum: number; sentence: string };
  readonly toolCalls: readonly { name: string; input: unknown }[];
  readonly usage: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; totalTokens?: number; costUsd?: number } | undefined;
}

/**
 * A provider that sends `tokens` as every request's output cap when the request sets none. Without a
 * cap OpenRouter reserves the model's whole output length against your credit (65,536 tokens for
 * qwen3-coder) and answers 402 when the balance is lower than that.
 */
export function capOutput(provider: ModelProvider, tokens: number): ModelProvider {
  const capped = Object.create(provider) as ModelProvider;
  const withCap = <T extends { maxOutputTokens?: number }>(request: T): T => (request.maxOutputTokens === undefined ? { ...request, maxOutputTokens: tokens } : request);
  Object.defineProperty(capped, "generate", { value: (request: Parameters<ModelProvider["generate"]>[0]) => provider.generate(withCap(request)) });
  if (provider.stream !== undefined) {
    Object.defineProperty(capped, "stream", { value: (request: Parameters<NonNullable<ModelProvider["stream"]>>[0], ...rest: unknown[]) => (provider.stream as (...args: unknown[]) => unknown)(withCap(request), ...rest) });
  }
  return capped;
}

/**
 * Runs the smoke on `provider`: the agent must call `add` with 27 and 15, then answer as
 * `{ sum, sentence }`. `runJson` checks the answer against the schema.
 */
export async function runSmoke(provider: ModelProvider, options: { spendBudget?: { maxRunUsd: number; reserveOutputTokens?: number }; maxOutputTokens?: number } = {}): Promise<SmokeResult> {
  if (options.maxOutputTokens !== undefined) provider = capOutput(provider, options.maxOutputTokens);
  const toolCalls: { name: string; input: unknown }[] = [];
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => {
      toolCalls.push({ name: "add", input: { a, b } });
      return { sum: a + b };
    }
  });
  const app = createOmega({
    providers: [provider],
    ...(options.spendBudget !== undefined ? { spendBudget: options.spendBudget } : {}),
    agents: [
      agent({
        name: "Adder",
        instructions: INSTRUCTIONS,
        model: provider.id,
        tools: [add],
        output: jsonObjectOutput({ sum: { type: "integer" }, sentence: { type: "string" } })
      })
    ]
  });
  const result = await app.runJson(QUESTION, { maxToolCalls: 3, signal: AbortSignal.timeout(180_000) });
  const usage = result.run.usage as SmokeResult["usage"];
  return { value: result.value as SmokeResult["value"], toolCalls, usage };
}

/** Which native structured-output field a request carried, by wire format. */
export function nativeFormatField(body: Json): string {
  if ((body.text as Json | undefined)?.format !== undefined) return "text.format";
  if ((body.output_config as Json | undefined)?.format !== undefined) return "output_config.format";
  if (body.response_format !== undefined) return "response_format";
  return "none (the schema travels in the system prompt)";
}

const toolNames = (body: Json): string[] =>
  (Array.isArray(body.tools) ? (body.tools as Json[]) : []).map((entry) => String(entry.name ?? (entry.function as Json | undefined)?.name ?? "?"));

/** What each request of a recording carried and what came back, one block per exchange. */
export function describeRecording(recording: Recording, result: SmokeResult): string[] {
  const lines: string[] = [];
  recording.exchanges.forEach((exchange, index) => {
    lines.push(`request ${index + 1}: ${exchange.method} ${exchange.url}`);
    lines.push(`  model ${JSON.stringify(exchange.body.model)}, tools [${toolNames(exchange.body).join(", ")}], stream ${exchange.body.stream === true}`);
    lines.push(`  structured output: ${nativeFormatField(exchange.body)}`);
    lines.push(`  reply: HTTP ${exchange.status}, ${exchange.contentType.split(";")[0]}`);
  });
  for (const call of result.toolCalls) lines.push(`tool call: ${call.name} ${JSON.stringify(call.input)}`);
  lines.push(`value: ${JSON.stringify(result.value)}`);
  if (result.usage !== undefined) {
    // Thinking a vendor reports on its own, or leaves inside the total only (Vertex's OpenAI-compatible endpoint).
    const { inputTokens = 0, outputTokens = 0, reasoningTokens, totalTokens } = result.usage;
    const hidden = reasoningTokens ?? (totalTokens !== undefined ? totalTokens - inputTokens - outputTokens : 0);
    const thinking = hidden > 0 ? `, ${hidden} thinking` : "";
    lines.push(`usage: ${result.usage.inputTokens ?? "?"} input, ${result.usage.outputTokens ?? "?"} output${thinking} tokens over ${recording.exchanges.length} calls`);
  }
  return lines;
}

/** The checks every live run must pass: one `add` call with 27 and 15, and a sum of 42. */
export function assertSmoke(result: SmokeResult): string[] {
  const problems: string[] = [];
  if (!result.toolCalls.some((call) => JSON.stringify(call.input) === JSON.stringify({ a: 27, b: 15 }))) {
    problems.push(`the model did not call add with 27 and 15 (calls: ${JSON.stringify(result.toolCalls)})`);
  }
  if (result.value?.sum !== 42) problems.push(`the answer's sum is ${JSON.stringify(result.value?.sum)}, not 42`);
  if (typeof result.value?.sentence !== "string" || result.value.sentence.length === 0) problems.push("the answer has no sentence");
  return problems;
}

/**
 * One credential a live test needs: a variable name, or a list of alternatives where any one will
 * do. An alternative that is itself a list needs all of its variables (a key id and its secret).
 */
export type LiveNeed = string | readonly (string | readonly string[])[];

/** True inside `scripts/docs/run-snippets.mjs`: its preload marks the process before any test loads. */
export const underDocsRunner = (): boolean => (globalThis as Record<symbol, unknown>)[Symbol.for("omega.docs.snippetRunner")] === true;

/**
 * The variables a vendor's live test needs: the ones that are missing, and the skip message.
 *
 * Missing variables skip the test as `KEY-PENDING`. With every variable set, the docs runner still
 * skips it (`docsRunner`), so `run-snippets` never makes a live call, whatever a developer's shell
 * holds: a live smoke runs only when its file is run directly. `docsRunner` follows the runner's
 * marker for the process environment (the default) and is false for an `env` a test builds.
 */
export function liveGate(
  vendor: string,
  needs: readonly LiveNeed[],
  env: Record<string, string | undefined> = process.env,
  docsRunner: boolean = env === process.env && underDocsRunner()
) {
  const set = (name: string) => (env[name] ?? "") !== "";
  const alternatives = (need: LiveNeed) => (typeof need === "string" ? [need] : need);
  const met = (alternative: string | readonly string[]) => (typeof alternative === "string" ? [alternative] : alternative).every(set);
  const named = (alternative: string | readonly string[]) => (typeof alternative === "string" ? alternative : alternative.join(" and "));
  const missing = needs
    .filter((need) => !alternatives(need).some(met))
    .map((need) => alternatives(need).map(named).join(" or "));
  const skip =
    missing.length > 0 ? `KEY-PENDING: set ${missing.join(", ")} to run the ${vendor} live smoke`
    : docsRunner ? `the docs runner never makes live calls: run this file with node --import tsx --test to call ${vendor}`
    : false;
  return { missing, skip };
}

/** Writes a recording as pretty JSON, for `OMEGA_LIVE_RECORD=1`. */
export function saveRecording(file: URL, recording: Recording): void {
  writeFileSync(file, `${JSON.stringify(recording, null, 2)}\n`);
}

/** Reads a recording written by {@link saveRecording}. */
export function loadRecording(file: URL): Recording {
  return JSON.parse(readFileSync(file, "utf8")) as Recording;
}
