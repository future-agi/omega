// The stream-cut resend is a retry-policy grant, `resendStreamCutBeforeOutput`, off by default. With the grant, a stream
// whose only request was answered and whose socket then closed before any model output (no content, tool-call,
// reasoning or usage delta; SSE comments and a role-only frame do not count) is sent again, up to 3 times per call chain
// (model-retry-stream-cut-n3.test.ts), each time with a visible `resent_after_cut` event, a retry record and its own
// spend settlement. Without it, such a cut stays final.
import { describe, expect, it } from "vitest";
import { chatCompletionsModel, modelRouter, structuredResponsesModel } from "./framework.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createRetryingModelProvider, isModelTransportFinal, type ModelRetryOptions } from "./model-retry.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger, type OmegaSpendLedgerEvent } from "./spend-budget.js";
import { collectModelStream } from "./streaming.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usageFrame = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 } })}\n\n`;
const okStream = `${frame({ role: "assistant", content: "ok" }, "stop")}${usageFrame}data: [DONE]\n\n`;
const heartbeat = ": keep-alive\n\n";

type Step = () => Promise<Response>;

function scripted(...steps: Step[]): { fetch: typeof fetch; sent: () => number; bodies: string[] } {
  let sent = 0;
  const bodies: string[] = [];
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    bodies.push(typeof init?.body === "string" ? init.body : "");
    return step();
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent, bodies };
}

const sse = (body: string): Step => async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

/** undici's body error when the socket closes mid-body: `terminated`, cause a SocketError. */
function terminated(code: string | null = "UND_ERR_SOCKET", message = "other side closed", name = "SocketError"): TypeError {
  return new TypeError("terminated", { cause: Object.assign(new Error(message), { name, ...(code === null ? {} : { code }) }) });
}
const reset = (): TypeError => terminated("ECONNRESET", "read ECONNRESET", "Error");

/** A 200 SSE answer that sends `first` (maybe nothing) and then fails its body with `error`. */
function cut(first: string, error: () => unknown = () => terminated()): Step {
  return async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (first !== "") controller.enqueue(new TextEncoder().encode(first));
      },
      pull(controller) {
        controller.error(error());
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

function chat(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}, id = "ab-model"): ModelProvider {
  return chatCompletionsModel({ id, baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: fetchImpl, ...extra });
}

interface RetryLog { attempts: number[]; cuts: Array<{ resentAfterCut: unknown; cutCause: unknown }> }

function retrying(provider: ModelProvider, log: RetryLog, grant: boolean | undefined, maxRetries = 8): ModelProvider {
  const options: ModelRetryOptions = {
    maxRetries, totalRetryBudgetMs: 600_000, jitter: "full", random: () => 0, sleep: async () => {},
    onRetry: (info) => {
      log.attempts.push(info.attempt);
      const record = info as unknown as Record<string, unknown>;
      if (record.resentAfterCut !== undefined) log.cuts.push({ resentAfterCut: record.resentAfterCut, cutCause: record.cutCause });
    },
    ...(grant === undefined ? {} : { resendStreamCutBeforeOutput: grant })
  } as ModelRetryOptions;
  return createRetryingModelProvider(provider, options);
}

const newLog = (): RetryLog => ({ attempts: [], cuts: [] });

async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<{ events: ModelStreamEvent[]; error: unknown }> {
  const events: ModelStreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
    return { events, error: undefined };
  } catch (error) {
    return { events, error };
  }
}

const resendEvents = (events: readonly ModelStreamEvent[]): ModelStreamEvent[] =>
  events.filter((event) => event.metadata?.resent_after_cut === true);

describe("resendStreamCutBeforeOutput off (the core default)", () => {
  it.each([["unset", undefined], ["false", false]] as const)("grant %s: a heartbeat then ECONNRESET on a direct stream is not sent again", async (_label, grant) => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log, grant).stream!(request));
    expect(error).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
    expect(resendEvents(events)).toEqual([]);
  });

  it("grant off: a cut after only the headers is not sent again", async () => {
    const transport = scripted(cut(""), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, false).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });
});

describe("resendStreamCutBeforeOutput on", () => {
  it("a heartbeat then ECONNRESET is sent again exactly once, with a resent_after_cut event naming the cause", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeUndefined();
    expect(transport.sent()).toBe(2);
    expect(log.attempts).toEqual([1]);
    expect(log.cuts).toEqual([{ resentAfterCut: true, cutCause: "socket-reset" }]);
    const resent = resendEvents(events);
    expect(resent).toHaveLength(1);
    expect(resent[0]!.kind).toBe("model.stream.retracted");
    expect(resent[0]!.metadata).toMatchObject({ resent_after_cut: true, cut_cause: "socket-reset", retry: 1, maxRetries: 1 });
    const response = await collectModelStream((async function* () { yield* events; })());
    expect(response.content).toBe("ok");
  });

  it("headers then a closed socket names the headers-then-close cause", async () => {
    const transport = scripted(cut(""), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeUndefined();
    expect(transport.sent()).toBe(2);
    expect(log.cuts).toEqual([{ resentAfterCut: true, cutCause: "headers-then-close" }]);
    expect(resendEvents(events)[0]!.metadata).toMatchObject({ resent_after_cut: true, cut_cause: "headers-then-close" });
  });

  it("a role-only frame is not model output: sent again once", async () => {
    const transport = scripted(cut(`${heartbeat}${frame({ role: "assistant" })}`, reset), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeUndefined();
    expect(transport.sent()).toBe(2);
    expect(log.attempts).toEqual([1]);
  });

  it("a cut after one content delta is not sent again", async () => {
    const transport = scripted(cut(frame({ role: "assistant", content: "partial" }), reset), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeDefined();
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
    expect(resendEvents(events)).toEqual([]);
  });

  it("a cut after a tool-call delta is not sent again", async () => {
    const tool = frame({ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "step", arguments: "" } }] });
    const transport = scripted(cut(tool, reset), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("a cut after a usage-only delta is not sent again", async () => {
    const transport = scripted(cut(`${heartbeat}${usageFrame}`), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeDefined();
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
    expect(resendEvents(events)).toEqual([]);
  });

  it("a cut after a reasoning delta is not sent again under the grant", async () => {
    // A code-less "other side closed" is a socket closure to the grant, but not an interrupted transport to the
    // reasoning-only replay rule, so only the grant could send this again.
    const transport = scripted(cut(frame({ role: "assistant", reasoning_content: "thinking" }), () => terminated(null)), sse(okStream));
    const log = newLog();
    const { events, error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
    expect(resendEvents(events)).toEqual([]);
  });

  it("after a reasoning delta the grant adds nothing: grant on and off send the same, with no resent_after_cut event", async () => {
    const counts: number[] = [];
    for (const grant of [false, true]) {
      const transport = scripted(cut(frame({ role: "assistant", reasoning_content: "thinking" }), reset), sse(okStream));
      const log = newLog();
      const { events } = await drain(retrying(chat(transport.fetch), log, grant).stream!(request));
      counts.push(transport.sent());
      expect(log.cuts).toEqual([]);
      expect(resendEvents(events)).toEqual([]);
    }
    expect(counts[1]).toBe(counts[0]);
  });

  it("a request with a provider-side web search (Chat Completions web_search_options) is not sent again", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch, { webSearchOptions: true }), log, true).stream!(request));
    expect(transport.bodies[0]).toContain("web_search_options");
    expect(error).toBeDefined();
    expect(isModelTransportFinal(error)).toBe(true);
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("a Responses request with a provider-executed tool (web search) is not sent again; the same request without it is", async () => {
    const responses = (fetchImpl: typeof fetch, serverTool: boolean): ModelProvider => structuredResponsesModel({
      id: "ab-responses", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: fetchImpl,
      ...(serverTool ? { hostedTools: { webSearch: true } } : {})
    } as Parameters<typeof structuredResponsesModel>[0]);
    const withTool = scripted(cut(heartbeat, reset));
    await drain(retrying(responses(withTool.fetch, true), newLog(), true).stream!(request));
    expect(withTool.bodies[0]).toContain("web_search");
    expect(withTool.sent()).toBe(1);
    const plain = scripted(cut(heartbeat, reset));
    await drain(retrying(responses(plain.fetch, false), newLog(), true, 3).stream!(request));
    expect(plain.sent()).toBe(4);
  });

  it("a request marked non-idempotent (metadata.idempotent false) is not sent again", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const marked = { ...request, metadata: { idempotent: false } } as ModelRequest;
    const { error } = await drain(retrying(chat(transport.fetch), log, true).stream!(marked));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("two separate calls each get their own resend", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream), cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const provider = retrying(chat(transport.fetch), log, true);
    expect((await drain(provider.stream!(request))).error).toBeUndefined();
    expect((await drain(provider.stream!(request))).error).toBeUndefined();
    expect(transport.sent()).toBe(4);
    expect(log.cuts).toHaveLength(2);
  });

  it("an existing veto applies first: replaySafe false on the cut is not sent again", async () => {
    const transport = scripted(cut(heartbeat, () => Object.assign(reset(), { replaySafe: false })), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, true).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("an existing veto applies first: maxRetries 0 sends once", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, true, 0).stream!(request));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
  });

  it("an existing veto applies first: a caller abort is not sent again", async () => {
    const controller = new AbortController();
    const transport = scripted(cut(heartbeat, () => { controller.abort(new DOMException("caller stop", "AbortError")); return reset(); }), sse(okStream));
    const log = newLog();
    const { error } = await drain(retrying(chat(transport.fetch), log, true).stream!({ ...request, signal: controller.signal } as ModelRequest));
    expect(error).toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("the grant is stream-only: generate with a body cut after the headers is not sent again", async () => {
    const answer = JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    const transport = scripted(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(answer.slice(0, 20))); },
      pull(controller) { controller.error(reset()); }
    }), { status: 200, headers: { "content-type": "application/json" } }), async () => new Response(answer, { status: 200, headers: { "content-type": "application/json" } }));
    const log = newLog();
    await expect(retrying(chat(transport.fetch), log, true).generate(request)).rejects.toBeDefined();
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("re-wrapping a granted retrying provider with new tuning keeps the grant", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const retuned = createRetryingModelProvider(retrying(chat(transport.fetch), newLog(), true), {
      maxRetries: 2, sleep: async () => {}, onRetry: ({ attempt }) => log.attempts.push(attempt)
    });
    const { error } = await drain(retuned.stream!(request));
    expect(error).toBeUndefined();
    expect(transport.sent()).toBe(2);
    expect(log.attempts).toEqual([1]);
  });
});

describe("resendStreamCutBeforeOutput on: the resend is recorded and counted", () => {
  const agentRequest = {
    agent: { name: "cut", instructions: "", model: "ab-model" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"]
  } as unknown as ModelRequest;

  it("each physical attempt settles against the spend cap: the cut attempt is charged, then the resend", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000,
      priceTable: { m: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 }, "ab-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } });
    const settled: OmegaSpendLedgerEvent[] = [];
    ledger.subscribe((event) => { if (event.kind === "settled") settled.push(event); });
    const provider = createSpendBudgetedModelProvider(retrying(chat(transport.fetch), log, true), ledger);
    const { error } = await drain(provider.stream!(agentRequest));
    expect(error).toBeUndefined();
    expect(transport.sent()).toBe(2);
    expect(log.cuts).toEqual([{ resentAfterCut: true, cutCause: "socket-reset" }]);
    const outcomes = settled.map((event) => (event as { settlement: { outcome: string } }).settlement.outcome);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[1]).toBe("completed");
    expect(outcomes[0]).not.toBe("not_dispatched");
    const first = (settled[0] as { settlement: { chargedSpend: { totalTokens: number } } }).settlement.chargedSpend.totalTokens;
    expect(first).toBeGreaterThan(0);
  });

  it("the run trace carries the resent_after_cut event on the step that was sent again", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const trace = new InMemoryTraceSink();
    const provider = retrying(chat(transport.fetch), newLog(), true);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming: "required", trace });
    const output = await runtime.run({ id: "cut", name: "Cut", model: provider.id, instructions: "Answer.", tools: [], sandbox: { mode: "none" } },
      { input: "hi" });
    expect(output.content).toBe("ok");
    expect(transport.sent()).toBe(2);
    const resent = trace.events.filter((event) => JSON.stringify(event.data).includes("\"resent_after_cut\":true"));
    expect(resent).toHaveLength(1);
    expect(resent[0]!.kind).toBe("model.stream.retracted");
    expect(JSON.stringify(resent[0]!.data)).toContain("\"cut_cause\":\"socket-reset\"");
    expect((resent[0]!.data as { turn?: unknown }).turn).toEqual(expect.any(Number));
  });
});

describe("resendStreamCutBeforeOutput on: output and provider-side work the parser sees", () => {
  const responsesFrame = (event: Record<string, unknown>): string => `data: ${JSON.stringify(event)}\n\n`;
  const responses = (fetchImpl: typeof fetch): ModelProvider => structuredResponsesModel({
    id: "ab-responses", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: fetchImpl
  } as Parameters<typeof structuredResponsesModel>[0]);

  it("a Responses stream cut after a raw reasoning_text delta is not sent again", async () => {
    const transport = scripted(cut(`${heartbeat}${responsesFrame({ type: "response.reasoning_text.delta", item_id: "r1", output_index: 0, content_index: 0, delta: "thinking" })}`, reset));
    const log = newLog();
    const { events } = await drain(retrying(responses(transport.fetch), log, true).stream!(request));
    expect(transport.sent()).toBe(1);
    expect(log.cuts).toEqual([]);
    expect(resendEvents(events)).toEqual([]);
  });

  it("a Responses stream cut after only a heartbeat is sent again, up to 3 times", async () => {
    const transport = scripted(cut(heartbeat, reset));
    const log = newLog();
    await drain(retrying(responses(transport.fetch), log, true, 3).stream!(request));
    expect(transport.sent()).toBe(4);
    expect(log.cuts).toHaveLength(3);
  });

  it.each(["sonar-pro", "gpt-4o-search-preview", "perplexity/sonar"])("a request to a model that searches on every call (%s) is not sent again", async (model) => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const provider = chatCompletionsModel({ id: "ab-model", baseUrl: "http://127.0.0.1:9/v1", model, apiKey: "k", fetch: transport.fetch });
    await drain(retrying(provider, log, true).stream!(request));
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("a request to the Perplexity API host is not sent again", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    const provider = chatCompletionsModel({ id: "ab-model", baseUrl: "https://api.perplexity.ai", model: "m", apiKey: "k", fetch: transport.fetch });
    await drain(retrying(provider, log, true).stream!(request));
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("a request whose extra_body turns on a provider search is not sent again", async () => {
    const transport = scripted(cut(heartbeat, reset), sse(okStream));
    const log = newLog();
    await drain(retrying(chat(transport.fetch, { extraBody: { search_parameters: { mode: "on" } } }), log, true).stream!(request));
    expect(transport.bodies[0]).toContain("search_parameters");
    expect(transport.sent()).toBe(1);
    expect(log.attempts).toEqual([]);
  });

  it("a resend the retry budget refuses leaves the chain's one resend for a later route", async () => {
    const first = scripted(cut(heartbeat, reset));
    const second = scripted(cut(heartbeat, reset), sse(okStream));
    const secondLog = newLog();
    const tight = createRetryingModelProvider(chat(first.fetch, {}, "route-a"), {
      maxRetries: 3, totalRetryBudgetMs: 0, sleep: async () => {}, resendStreamCutBeforeOutput: true
    } as ModelRetryOptions);
    const router = modelRouter({ id: "router", providers: [tight, retrying(chat(second.fetch, {}, "route-b"), secondLog, true)], fallbackOnError: true, streamLive: true });
    const { error } = await drain(router.stream!(request));
    expect(error).toBeUndefined();
    expect(first.sent()).toBe(1);
    expect(second.sent()).toBe(2);
    expect(secondLog.cuts).toHaveLength(1);
  });
});
