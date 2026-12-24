// The gateway-status resend grant (`resendGatewayErrorStatus`) and the public request tracking (`trackModelFetch`):
// - a provider of the caller's own, whose `fetch` is wrapped in `trackModelFetch`, records the same no-send evidence
//   as Core's HTTP providers, so a reset before any response is sent again with or without the grant (no policy change);
// - with the grant on, 502, 503 and 504 are sent again, up to 3 times per call inside `maxRetries`, after every veto;
//   429 and 500 are not; with a provider-executed tool or a remote MCP approval in the body only 503 is;
// - each resend calls `onRetry` with `resentAfterStatus`, yields one body-free `model.stream.retracted` event on a
//   stream, settles as its own spend attempt, and counts against a per-run budget apart from the stream-cut budget.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import * as core from "./index.js";
import { chatCompletionsModel } from "./framework.js";
import { createRetryingModelProvider, isModelTransportFinal, modelErrorHttpStatus, namedModelRetries, type ModelRetryInfo, type ModelRetryOptions } from "./model-retry.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { withStreamCutResendRun } from "./model-stream-cut-resend.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger, type OmegaSpendLedgerEvent } from "./spend-budget.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

/** The export under test, read at run time so each case fails on its own where it is missing. */
const trackModelFetch = (fetchImpl: typeof fetch): typeof fetch => {
  const track = (core as Record<string, unknown>).trackModelFetch;
  if (typeof track !== "function") throw new TypeError("@omega/core exports no trackModelFetch");
  return (track as (inner: typeof fetch) => typeof fetch)(fetchImpl);
};

/** The run-scoped generate entry, read at run time for the same reason. */
async function inGatewayRun<T>(run: object, work: () => Promise<T>): Promise<T> {
  const module = await import("./model-gateway-error-resend.js").catch(() => undefined) as
    { withGatewayErrorResendRun?: <R>(run: object, work: () => R) => R } | undefined;
  if (module?.withGatewayErrorResendRun === undefined) throw new TypeError("no gateway-status resend run count");
  return module.withGatewayErrorResendRun(run, work);
}

type Step = "ok" | "reset" | number | { status: number; retryAfter?: string };
type Mode = "stream" | "generate";

const REQUEST_MARKER = "request-body-marker-7c1";
const RESPONSE_MARKER = "response-body-marker-9e4";

/** undici's error for a request whose socket was reset before any response: `fetch failed`, cause ECONNRESET. */
function resetBeforeResponse(): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104, syscall: "read" }) });
}

function scripted(...steps: Step[]): { fetch: typeof fetch; sent: () => number; bodies: string[] } {
  let sent = 0;
  const bodies: string[] = [];
  const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    bodies.push(String(init?.body));
    if (step === "reset") throw resetBeforeResponse();
    if (step === "ok") return Response.json({ text: "done" });
    const { status, retryAfter } = typeof step === "number" ? { status: step, retryAfter: undefined } : step;
    return new Response(JSON.stringify({ error: { message: RESPONSE_MARKER } }), {
      status, headers: { "content-type": "application/json", ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }) }
    });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent, bodies };
}

/**
 * A model provider of the caller's own: one JSON POST per call through the `fetch` it is given, a non-2xx answer thrown
 * as Core's `ModelProviderHttpError` with the answer's `Retry-After`.
 */
function customProvider(fetchImpl: typeof fetch, body: Record<string, unknown> = { model: "m", tools: [{ type: "function", function: { name: "f" } }] }): ModelProvider {
  const send = async (request: ModelRequest): Promise<string> => {
    const response = await fetchImpl("http://relay.invalid/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, marker: REQUEST_MARKER }),
      ...(request.signal === undefined ? {} : { signal: request.signal })
    });
    if (!response.ok) {
      const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
      throw new ModelProviderHttpError(`Model provider custom failed: ${response.status} ${await response.text()}`, response.status,
        Number.isFinite(seconds) ? seconds * 1000 : undefined);
    }
    return ((await response.json()) as { text: string }).text;
  };
  return {
    id: "custom",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return { content: await send(request) } as ModelResponse;
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.started", metadata: { providerId: "custom" } };
      const text = await send(request);
      yield { kind: "model.stream.delta", content: text };
      yield { kind: "model.stream.completed", response: { content: text } as ModelResponse };
    }
  };
}

const request = { agent: { name: "gw", instructions: "", model: "custom" }, messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

function retrying(provider: ModelProvider, log: ModelRetryInfo[], extra: Partial<ModelRetryOptions> & Record<string, unknown> = {}): ModelProvider {
  return createRetryingModelProvider(provider, {
    resendGatewayErrorStatus: true, baseDelayMs: 0, sleep: async () => {}, onRetry: (info) => { log.push(info); }, ...extra
  } as ModelRetryOptions);
}

async function call(provider: ModelProvider, mode: Mode, input: ModelRequest = request): Promise<{ content: unknown; error: unknown; events: ModelStreamEvent[] }> {
  const events: ModelStreamEvent[] = [];
  try {
    if (mode === "generate") return { content: (await provider.generate(input)).content, error: undefined, events };
    let content: unknown;
    for await (const event of provider.stream!(input)) {
      events.push(event);
      if (event.kind === "model.stream.completed") content = event.response?.content;
    }
    return { content, error: undefined, events };
  } catch (error) {
    return { content: undefined, error, events };
  }
}

const attempts = (log: ModelRetryInfo[]): number[] => log.map((info) => info.attempt);
const statuses = (log: ModelRetryInfo[]): unknown[] => log.map((info) => (info as { resentAfterStatus?: unknown }).resentAfterStatus);
const gatewayEvents = (events: ModelStreamEvent[]): ModelStreamEvent[] =>
  events.filter((event) => event.kind === "model.stream.retracted" && (event.metadata as { reason?: unknown } | undefined)?.reason === "gateway_error_resend");

describe.each(["stream", "generate"] as const)("gateway-status resend grant through trackModelFetch / %s", (mode) => {
  it("502, 502, 200: resends attempts 1 and 2, then the call finishes", async () => {
    const wire = scripted(502, 502, "ok");
    const log: ModelRetryInfo[] = [];
    const { content, error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log), mode);
    expect(error).toBeUndefined();
    expect(content).toBe("done");
    expect(attempts(log)).toEqual([1, 2]);
    expect(statuses(log)).toEqual([502, 502]);
    expect(wire.sent()).toBe(3);
  });

  it("a reset before any response, then 200: resends attempt 1", async () => {
    const wire = scripted("reset", "ok");
    const log: ModelRetryInfo[] = [];
    const { content, error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log), mode);
    expect(error).toBeUndefined();
    expect(content).toBe("done");
    expect(attempts(log)).toEqual([1]);
    expect(statuses(log)).toEqual([undefined]);
  });

  it("502 four times: resends attempts 1 to 3, then the fourth 502 ends the call", async () => {
    const wire = scripted(502, 502, 502, 502, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log, { maxRetries: 8 }), mode);
    expect(modelErrorHttpStatus(error)).toBe(502);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(attempts(log)).toEqual([1, 2, 3]);
    expect(wire.sent()).toBe(4);
  });

  it("a count a person named goes past the cap of 3, and a wrapper around it keeps that within its own count", async () => {
    for (const [named, sent] of [[0, 1], [1, 2], [5, 6], [12, 13]] as const) {
      const wire = scripted(502);
      await inGatewayRun({}, () => call(retrying(customProvider(trackModelFetch(wire.fetch)), [], namedModelRetries(named)), mode));
      expect(wire.sent(), `named ${named}`).toBe(sent);
    }
    for (const [outer, sent] of [[2, 3], [5, 6], [9, 6]] as const) {
      const wire = scripted(502);
      const inner = retrying(customProvider(trackModelFetch(wire.fetch)), [], namedModelRetries(5));
      await call(retrying(inner, [], { maxRetries: outer }), mode);
      expect(wire.sent(), `within ${outer}`).toBe(sent);
    }
  });

  it("502, a reset, 429: resends attempts 1 and 2, then stops on the 429", async () => {
    const wire = scripted(502, "reset", 429, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log), mode);
    expect(modelErrorHttpStatus(error)).toBe(429);
    expect(attempts(log)).toEqual([1, 2]);
    expect(statuses(log)).toEqual([502, undefined]);
    expect(wire.sent()).toBe(3);
  });

  it("grant off: a 502 is not sent again", async () => {
    const wire = scripted(502, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log, { resendGatewayErrorStatus: undefined }), mode);
    expect(modelErrorHttpStatus(error)).toBe(502);
    expect(log).toEqual([]);
    expect(wire.sent()).toBe(1);
  });

  it("grant off: a reset before any response is sent again through trackModelFetch evidence", async () => {
    const wire = scripted("reset", "ok");
    const log: ModelRetryInfo[] = [];
    const { content, error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log, { resendGatewayErrorStatus: undefined }), mode);
    expect(error).toBeUndefined();
    expect(content).toBe("done");
    expect(attempts(log)).toEqual([1]);
  });

  it("grant off, with the fetch not wrapped: the same reset is not sent again (the wrapper adds the evidence)", async () => {
    const wire = scripted("reset", "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(customProvider(wire.fetch), log, { resendGatewayErrorStatus: undefined }), mode);
    expect(error).toBeInstanceOf(TypeError);
    expect(log).toEqual([]);
    expect(wire.sent()).toBe(1);
  });

  it("dispatch evidence with a 503 stops the call", async () => {
    for (const dispatched of [true, false, "unknown"] as const) {
      let sent = 0;
      const provider: ModelProvider = {
        id: "dispatch", supports: ["text"],
        async generate() { sent += 1; throw new ModelProviderHttpError("Model provider dispatch failed: 503", 503, undefined, undefined, undefined, undefined, { dispatched }); },
        async *stream() { sent += 1; throw new ModelProviderHttpError("Model provider dispatch failed: 503", 503, undefined, undefined, undefined, undefined, { dispatched }); }
      };
      const log: ModelRetryInfo[] = [];
      const { error } = await call(retrying(provider, log), mode);
      expect(modelErrorHttpStatus(error)).toBe(503);
      expect(log).toEqual([]);
      expect(sent).toBe(1);
    }
  });

  it("a provider-executed tool in the body: 503 is sent again, 502 and 504 stop", async () => {
    const body = { model: "m", tools: [{ type: "web_search_preview" }] };
    for (const [status, resent] of [[503, true], [502, false], [504, false]] as const) {
      const wire = scripted(status, "ok");
      const log: ModelRetryInfo[] = [];
      const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch), body), log), mode);
      expect(error === undefined, `status ${status}`).toBe(resent);
      expect(wire.sent(), `status ${status}`).toBe(resent ? 2 : 1);
    }
  });

  it("a remote MCP approval in the body: 503 is sent again, 502 and 504 stop", async () => {
    const body = { model: "m", input: [{ type: "mcp_approval_response", approval_request_id: "a1", approve: true }] };
    for (const [status, resent] of [[503, true], [502, false], [504, false]] as const) {
      const wire = scripted(status, "ok");
      const log: ModelRetryInfo[] = [];
      const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch), body), log), mode);
      expect(error === undefined, `status ${status}`).toBe(resent);
      expect(wire.sent(), `status ${status}`).toBe(resent ? 2 : 1);
    }
  });

  it("a body the wrapper did not see (fetch not wrapped): only 503 is sent again", async () => {
    for (const [status, resent] of [[503, true], [502, false], [504, false]] as const) {
      const wire = scripted(status, "ok");
      const { error } = await call(retrying(customProvider(wire.fetch), []), mode);
      expect(error === undefined, `status ${status}`).toBe(resent);
    }
  });

  it("a 500 is not sent again by the grant", async () => {
    const wire = scripted(500, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log, { maxRetries: 8 }), mode);
    expect(modelErrorHttpStatus(error)).toBe(500);
    expect(log).toEqual([]);
    expect(wire.sent()).toBe(1);
  });

  it("Retry-After is honored, and an ask past maxRetryAfterMs ends the call", async () => {
    const waits: number[] = [];
    const wire = scripted({ status: 503, retryAfter: "2" }, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log, { jitter: "none", sleep: async (ms: number) => { waits.push(ms); } }), mode);
    expect(error).toBeUndefined();
    expect(log.map((info) => info.delayMs)).toEqual([2_000]);
    expect(waits).toEqual([2_000]);
    const long = scripted({ status: 503, retryAfter: "120" }, "ok");
    const longLog: ModelRetryInfo[] = [];
    const ended = await call(retrying(customProvider(trackModelFetch(long.fetch)), longLog, { maxRetryAfterMs: 60_000 }), mode);
    expect(modelErrorHttpStatus(ended.error)).toBe(503);
    expect(longLog).toEqual([]);
    expect(long.sent()).toBe(1);
  });

  it("the backoff before a gateway-status resend is jittered and capped at maxDelayMs", async () => {
    const wire = scripted(503, 503, 503, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), log, { baseDelayMs: 1_000, maxDelayMs: 1_500, random: () => 0.5 }), mode);
    expect(error).toBeUndefined();
    expect(log.map((info) => info.delayMs)).toEqual([750, 1_125, 1_125]);
  });

  it("an abort during the wait ends the call, and nothing more is sent", async () => {
    const controller = new AbortController();
    const wire = scripted(503, "ok");
    const provider = retrying(customProvider(trackModelFetch(wire.fetch)), [], {
      sleep: () => new Promise<void>(() => {}), onRetry: () => { queueMicrotask(() => controller.abort(new Error("caller stopped"))); }
    });
    const { error } = await call(provider, mode, { ...request, signal: controller.signal } as ModelRequest);
    expect((error as Error).message).toBe("caller stopped");
    expect(wire.sent()).toBe(1);
  });

  it("the per-run budget is apart from the stream-cut budget and keyed on the run's context object", async () => {
    const runA = {};
    const runB = {};
    const wire = scripted(502, "ok", 502, 502, "ok");
    const log: ModelRetryInfo[] = [];
    const provider = retrying(customProvider(trackModelFetch(wire.fetch)), log, { resendGatewayErrorRunBudget: 1, resendStreamCutRunBudget: 0, resendStreamCutBeforeOutput: true });
    const inRun = (run: object) => mode === "generate"
      ? inGatewayRun(run, () => call(provider, mode))
      : call({ ...provider, stream: (input: ModelRequest) => withStreamCutResendRun(run, () => provider.stream!(input)) } as ModelProvider, mode);
    const first = await inRun(runA);
    expect(first.error).toBeUndefined();
    const second = await inRun(runA);
    expect(modelErrorHttpStatus(second.error)).toBe(502);
    const third = await inRun(runB);
    expect(third.error).toBeUndefined();
    expect(attempts(log)).toEqual([1, 1]);
    if (mode === "stream") {
      const spent = second.events.filter((event) => event.kind === "model.stream.retracted" &&
        (event.metadata as { reason?: unknown }).reason === "gateway_error_resend_budget_exhausted");
      expect(spent).toHaveLength(1);
      expect(spent[0]!.metadata).toMatchObject({ gateway_error_resend_run_budget: 1, gateway_error_resends_in_run: 1 });
    }
  });

  it("a resend refused by totalRetryBudgetMs gives its run budget back", async () => {
    const run = {};
    const wire = scripted({ status: 503, retryAfter: "5" }, 503, "ok");
    const provider = retrying(customProvider(trackModelFetch(wire.fetch)), [], { resendGatewayErrorRunBudget: 1, totalRetryBudgetMs: 1_000 });
    const inRun = () => mode === "generate"
      ? inGatewayRun(run, () => call(provider, mode))
      : call({ ...provider, stream: (input: ModelRequest) => withStreamCutResendRun(run, () => provider.stream!(input)) } as ModelProvider, mode);
    expect(modelErrorHttpStatus((await inRun()).error)).toBe(503);
    expect((await inRun()).error).toBeUndefined();
  });
});

describe("gateway-status resend trace and spend", () => {
  it("each resend yields one model.stream.retracted event with no request or response body", async () => {
    const wire = scripted(502, 503, "ok");
    const { events, error } = await call(retrying(customProvider(trackModelFetch(wire.fetch)), []), "stream");
    expect(error).toBeUndefined();
    const resends = gatewayEvents(events);
    expect(resends).toHaveLength(2);
    expect(resends.map((event) => event.metadata)).toEqual([
      { reason: "gateway_error_resend", status: 502, attempt: 1, gateway_resend_budget_left: 2, providerId: "custom" },
      { reason: "gateway_error_resend", status: 503, attempt: 2, gateway_resend_budget_left: 1, providerId: "custom" }
    ]);
    expect(JSON.stringify(resends)).not.toContain(REQUEST_MARKER);
    expect(JSON.stringify(resends)).not.toContain(RESPONSE_MARKER);
    expect(wire.bodies.every((body) => body.includes(REQUEST_MARKER))).toBe(true);
  });

  it.each(["stream", "generate"] as const)("%s: each failed attempt and the answer settle as separate spend attempts", async (mode) => {
    const frame = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      return sent <= 2
        ? new Response(JSON.stringify({ error: { message: "bad gateway" } }), { status: 502, headers: { "content-type": "application/json" } })
        : mode === "stream" ? new Response(frame, { status: 200, headers: { "content-type": "text/event-stream" } })
          : Response.json({ id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
    }) as unknown as typeof fetch;
    const chat = chatCompletionsModel({ id: "gw-model", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: trackModelFetch(fetchImpl) });
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000,
      priceTable: { m: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 }, "gw-model": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } });
    const settled: OmegaSpendLedgerEvent[] = [];
    ledger.subscribe((event) => { if (event.kind === "settled") settled.push(event); });
    const log: ModelRetryInfo[] = [];
    const agentRequest = { agent: { name: "gw", instructions: "", model: "gw-model" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;
    const { error } = await call(createSpendBudgetedModelProvider(retrying(chat, log), ledger), mode, agentRequest);
    expect(error).toBeUndefined();
    expect(sent).toBe(3);
    expect(statuses(log)).toEqual([502, 502]);
    const outcomes = settled.map((event) => (event as { settlement: { outcome: string } }).settlement.outcome);
    expect(outcomes).toHaveLength(3);
    expect(outcomes[0]).toBe(outcomes[1]);
    expect(outcomes[0]).not.toBe("completed");
    expect(outcomes[2]).toBe("completed");
  });

  it("gateway-status resends leave the run's stream-cut budget whole", async () => {
    const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const ok = `${frame({ role: "assistant", content: "ok" }, "stop")}data: [DONE]\n\n`;
    const cut = (): Response => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) }));
    } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    const steps: Array<() => Response> = [
      () => new Response("{}", { status: 502 }), () => new Response("{}", { status: 503 }), () => new Response(ok, { status: 200, headers: { "content-type": "text/event-stream" } }),
      cut, () => new Response(ok, { status: 200, headers: { "content-type": "text/event-stream" } })
    ];
    let sent = 0;
    const fetchImpl = (async () => steps[sent++]!()) as unknown as typeof fetch;
    const log: ModelRetryInfo[] = [];
    const chat = chatCompletionsModel({ id: "gw-model", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: trackModelFetch(fetchImpl) });
    const provider = retrying(chat, log, { resendStreamCutBeforeOutput: true, resendStreamCutRunBudget: 1, resendGatewayErrorRunBudget: 2 });
    const run = {};
    for (let i = 0; i < 2; i += 1) {
      const { error } = await call({ ...provider, stream: (input: ModelRequest) => withStreamCutResendRun(run, () => provider.stream!(input)) } as ModelProvider, "stream");
      expect(error).toBeUndefined();
    }
    expect(sent).toBe(5);
    expect(log.map((info) => (info as { resentAfterStatus?: unknown; resentAfterCut?: unknown }).resentAfterStatus ?? (info as { resentAfterCut?: unknown }).resentAfterCut)).toEqual([502, 503, true]);
  });

  it("re-wrapping a retrying provider keeps the grant and its run budget; resendGatewayErrorRunBudget is validated", async () => {
    const wire = scripted(502, "ok");
    const log: ModelRetryInfo[] = [];
    const inner = retrying(customProvider(trackModelFetch(wire.fetch)), [], { resendGatewayErrorRunBudget: 2 });
    const outer = createRetryingModelProvider(inner, { maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, onRetry: (info) => { log.push(info); } });
    expect((await call(outer, "generate")).error).toBeUndefined();
    expect(statuses(log)).toEqual([502]);
    const inherited = (outer as unknown as Record<symbol, { resendGatewayError?: unknown; resendGatewayErrorRunBudget?: unknown }>)[Symbol.for("omega.model-retry.inner")];
    expect(inherited).toMatchObject({ resendGatewayError: true, resendGatewayErrorRunBudget: 2 });
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => createRetryingModelProvider(customProvider(wire.fetch), { resendGatewayErrorRunBudget: bad } as ModelRetryOptions))
        .toThrow("Model retry resendGatewayErrorRunBudget must be a non-negative integer.");
    }
  });
});

describe("trackModelFetch evidence belongs to the request it tracked", () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server !== undefined) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it("an inner fetch that receives a response and then throws a reset records no evidence and is not sent again", async () => {
    let hits = 0;
    server = createServer((_req, res) => { hits += 1; res.writeHead(200, { "content-type": "application/json" }); res.end("{\"text\":\"answered\"}"); });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
    // Sends, receives the answer, and then throws a reset of its own: the misuse the doc comment rules out.
    const answeredThenReset = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await globalThis.fetch(url, init);
      await response.text();
      throw resetBeforeResponse();
    }) as unknown as typeof fetch;
    for (const grant of [undefined, true]) {
      hits = 0;
      const log: ModelRetryInfo[] = [];
      for (const mode of ["stream", "generate"] as const) {
        const { error } = await call(retrying(customProvider(trackModelFetch(answeredThenReset)), log, { resendGatewayErrorStatus: grant }), mode);
        expect(error).toBeInstanceOf(TypeError);
      }
      expect(log).toEqual([]);
      expect(hits).toBe(2);
    }
  });

  it("a request sent outside a retry attempt records nothing, and a second request in one attempt is not eligible", async () => {
    const outside = scripted("reset");
    await expect(trackModelFetch(outside.fetch)("http://relay.invalid/", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(TypeError);
    let sent = 0;
    const twice = (async () => { sent += 1; throw resetBeforeResponse(); }) as unknown as typeof fetch;
    const tracked = trackModelFetch(twice);
    const provider: ModelProvider = {
      id: "twice", supports: ["text"],
      async generate() {
        await tracked("http://relay.invalid/a", { method: "POST", body: "{}" }).catch(() => undefined);
        await tracked("http://relay.invalid/b", { method: "POST", body: "{}" });
        return { content: "unreachable" } as ModelResponse;
      }
    };
    const log: ModelRetryInfo[] = [];
    const { error } = await call(retrying(provider, log), "generate");
    expect(error).toBeInstanceOf(TypeError);
    expect(log).toEqual([]);
    expect(sent).toBe(2);
  });

  it("a Core provider given a wrapped fetch tracks each request once", async () => {
    let wire = scripted("reset", "ok");
    let sent = 0;
    const sse = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent += 1;
      if (sent === 1) return wire.fetch(input, init);
      return new Response(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    for (const timeoutMs of [undefined, 0]) {
      sent = 0;
      wire = scripted("reset", "ok");
      const log: ModelRetryInfo[] = [];
      const chat = chatCompletionsModel({ baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", fetch: trackModelFetch(sse), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      const { error } = await call(retrying(chat, log, { resendGatewayErrorStatus: undefined }), "stream");
      expect(error, `timeoutMs ${timeoutMs}`).toBeUndefined();
      expect(attempts(log)).toEqual([1]);
    }
  });
});
