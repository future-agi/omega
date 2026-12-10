// A connect-phase ECONNREFUSED (the connection was refused, so no request byte was written) is no-send evidence:
// - read from the error's cause chain (code ECONNREFUSED and syscall "connect"), not from its message;
// - an AggregateError (several addresses) counts only when every member is a connect-phase ECONNREFUSED;
// - the attempt's only request, with no response and no request byte written;
// - each such resend counts against the per-call cap (3, inside maxRetries) and the per-run budget, waits a jittered
//   backoff, and yields one `model.stream.retracted` event with `cause: "connect_refused"`.
// A socket closed after the request was answered stays final unless the stream-cut grant applies.
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { chatCompletionsModel } from "./framework.js";
import { createRetryingModelProvider, isModelTransportFinal, type ModelRetryInfo, type ModelRetryOptions } from "./model-retry.js";
import { withStreamCutResendRun } from "./model-stream-cut-resend.js";
import * as core from "./index.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

type Mode = "stream" | "generate";

const sse = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
const answer = (mode: Mode): Response => mode === "stream"
  ? new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  : Response.json({ id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });

/** undici's error for a refused connect: `fetch failed`, cause an Error with code ECONNREFUSED and syscall connect. */
function connectRefused(): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4100"), { code: "ECONNREFUSED", errno: -111, syscall: "connect", address: "127.0.0.1", port: 4100 }) });
}
function member(code: string, address: string): Error {
  return Object.assign(new Error(`connect ${code} ${address}:4100`), { code, syscall: "connect", address, port: 4100 });
}
function aggregate(...members: Error[]): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new AggregateError(members), { code: members[0]!.code }) });
}

type Step = "ok" | (() => unknown);

function scripted(mode: Mode, ...steps: Step[]): { fetch: typeof fetch; sent: () => number } {
  let sent = 0;
  const fetchImpl = (async () => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    if (step === "ok") return answer(mode);
    throw step();
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent };
}

function chat(fetchImpl: typeof fetch): ModelProvider {
  return chatCompletionsModel({ id: "relay-model", baseUrl: "http://127.0.0.1:4100/v1", model: "m", apiKey: "k", strictTools: true, fetch: fetchImpl });
}

const request = { agent: { name: "cr", instructions: "", model: "relay-model" }, messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

function bare(provider: ModelProvider, log: ModelRetryInfo[], extra: Partial<ModelRetryOptions> = {}): ModelProvider {
  return createRetryingModelProvider(provider, { baseDelayMs: 0, sleep: async () => {}, onRetry: (info) => { log.push(info); }, ...extra } as ModelRetryOptions);
}

async function call(provider: ModelProvider, mode: Mode): Promise<{ error: unknown; events: ModelStreamEvent[] }> {
  const events: ModelStreamEvent[] = [];
  try {
    if (mode === "generate") await provider.generate(request);
    else for await (const event of provider.stream!(request)) events.push(event);
    return { error: undefined, events };
  } catch (error) {
    return { error, events };
  }
}

const refusedFlag = (log: ModelRetryInfo[]): unknown[] => log.map((info) => (info as { resentAfterConnectRefused?: unknown }).resentAfterConnectRefused);

/** A loopback port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe.each(["stream", "generate"] as const)("connect-phase ECONNREFUSED / %s", (mode) => {
  it("a refused connect, then 200: resent once under a bare retry wrapper", async () => {
    const wire = scripted(mode, connectRefused, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(bare(chat(wire.fetch), log), mode);
    expect(error).toBeUndefined();
    expect(log.map((info) => info.attempt)).toEqual([1]);
    expect(refusedFlag(log)).toEqual([true]);
    expect(wire.sent()).toBe(2);
  });

  it("a real refused connect to a closed loopback port through a counting fetch, then 200: resent once", async () => {
    const port = await closedPort();
    let sent = 0;
    const counting = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent += 1;
      if (sent === 1) return globalThis.fetch(`http://127.0.0.1:${port}/v1/chat/completions`, init);
      return answer(mode);
    }) as unknown as typeof fetch;
    const log: ModelRetryInfo[] = [];
    const { error } = await call(bare(chat(counting), log), mode);
    expect(error).toBeUndefined();
    expect(refusedFlag(log)).toEqual([true]);
    expect(sent).toBe(2);
  });

  it("an AggregateError whose members are all connect-phase ECONNREFUSED is resent", async () => {
    const wire = scripted(mode, () => aggregate(member("ECONNREFUSED", "::1"), member("ECONNREFUSED", "127.0.0.1")), "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(bare(chat(wire.fetch), log), mode);
    expect(error).toBeUndefined();
    expect(refusedFlag(log)).toEqual([true]);
  });

  it("a mixed AggregateError stays final", async () => {
    const wire = scripted(mode, () => aggregate(member("ECONNREFUSED", "::1"), member("ETIMEDOUT", "127.0.0.1")), "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(bare(chat(wire.fetch), log), mode);
    expect(error).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(log).toEqual([]);
    expect(wire.sent()).toBe(1);
  });

  it("ECONNREFUSED read from the message alone, or without syscall connect, stays final", async () => {
    for (const make of [
      () => new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:4100") }),
      () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "read" }) })
    ]) {
      const wire = scripted(mode, make, "ok");
      const log: ModelRetryInfo[] = [];
      const { error } = await call(bare(chat(wire.fetch), log), mode);
      expect(error).toBeInstanceOf(TypeError);
      expect(log).toEqual([]);
      expect(wire.sent()).toBe(1);
    }
  });

  it("a refusal on a second request in the same attempt stays final", async () => {
    const trackModelFetch = (core as Record<string, unknown>).trackModelFetch as ((inner: typeof fetch) => typeof fetch) | undefined;
    let sent = 0;
    const inner = (async () => { sent += 1; if (sent === 1) return new Response("{}", { status: 200 }); throw connectRefused(); }) as unknown as typeof fetch;
    const tracked = trackModelFetch === undefined ? inner : trackModelFetch(inner);
    const provider: ModelProvider = {
      id: "two-requests", supports: ["text"],
      async generate() {
        await tracked("http://127.0.0.1:4100/a", { method: "POST", body: "{}" });
        await tracked("http://127.0.0.1:4100/b", { method: "POST", body: "{}" });
        return { content: "unreachable" } as ModelResponse;
      },
      async *stream() {
        await tracked("http://127.0.0.1:4100/a", { method: "POST", body: "{}" });
        await tracked("http://127.0.0.1:4100/b", { method: "POST", body: "{}" });
        yield { kind: "model.stream.delta", content: "unreachable" };
      }
    };
    const log: ModelRetryInfo[] = [];
    const { error } = await call(bare(provider, log), mode);
    expect(error).toBeInstanceOf(TypeError);
    expect(log).toEqual([]);
    expect(sent).toBe(2);
  });

  it("a relay that stays down: 3 resends per call inside maxRetries, then final", async () => {
    const wire = scripted(mode, connectRefused);
    const log: ModelRetryInfo[] = [];
    const { error } = await call(bare(chat(wire.fetch), log, { maxRetries: 8 }), mode);
    expect(error).toBeInstanceOf(TypeError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(log.map((info) => info.attempt)).toEqual([1, 2, 3]);
    expect(wire.sent()).toBe(4);
  });

  it("each resend waits a jittered backoff", async () => {
    const wire = scripted(mode, connectRefused, connectRefused, "ok");
    const log: ModelRetryInfo[] = [];
    const { error } = await call(bare(chat(wire.fetch), log, { baseDelayMs: 1_000, maxDelayMs: 8_000, random: () => 0.5 }), mode);
    expect(error).toBeUndefined();
    expect(log.map((info) => info.delayMs)).toEqual([750, 1_500]);
  });
});

describe("connect-phase ECONNREFUSED: run budget, trace and stream cuts", () => {
  it("the run's budget stops a relay that stays down across calls", async () => {
    const run = {};
    const wire = scripted("stream", connectRefused, "ok", connectRefused, "ok");
    const log: ModelRetryInfo[] = [];
    const provider = bare(chat(wire.fetch), log, { resendGatewayErrorRunBudget: 1 } as Partial<ModelRetryOptions>);
    const inRun = () => call({ ...provider, stream: (input: ModelRequest) => withStreamCutResendRun(run, () => provider.stream!(input)) } as ModelProvider, "stream");
    expect((await inRun()).error).toBeUndefined();
    const second = await inRun();
    expect(second.error).toBeInstanceOf(TypeError);
    expect(refusedFlag(log)).toEqual([true]);
    expect(second.events.filter((event) => event.kind === "model.stream.retracted" &&
      (event.metadata as { reason?: unknown }).reason === "gateway_error_resend_budget_exhausted")).toHaveLength(1);
  });

  it("each resend yields one model.stream.retracted event with cause connect_refused", async () => {
    const wire = scripted("stream", connectRefused, "ok");
    const { events, error } = await call(bare(chat(wire.fetch), []), "stream");
    expect(error).toBeUndefined();
    const resends = events.filter((event) => event.kind === "model.stream.retracted");
    expect(resends.map((event) => event.metadata)).toEqual([
      { reason: "gateway_error_resend", cause: "connect_refused", attempt: 1, gateway_resend_budget_left: 2, providerId: "relay-model" }
    ]);
  });

  it("UND_ERR_SOCKET after the request was answered stays final unless the stream-cut grant applies", async () => {
    const cut = (): Response => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) }));
    } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    for (const grant of [false, true]) {
      let sent = 0;
      const fetchImpl = (async () => (sent++ === 0 ? cut() : answer("stream"))) as unknown as typeof fetch;
      const log: ModelRetryInfo[] = [];
      const { error } = await call(bare(chat(fetchImpl), log, { resendStreamCutBeforeOutput: grant }), "stream");
      expect(error === undefined, `stream-cut grant ${grant}`).toBe(grant);
      expect(log.length).toBe(grant ? 1 : 0);
      expect(refusedFlag(log).every((flag) => flag === undefined)).toBe(true);
    }
  });
});
