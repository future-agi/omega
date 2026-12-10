// A run records one `model.generate.resent` trace event for each re-send the retry wrapper makes on the generate path,
// as the stream path records a `model.stream.retracted` event: the status or the cause, the attempt, the wait and the
// budget left, and no request or response body.
import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import { createRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider } from "./types.js";

const PROMPT = "synthetic prompt for the resend trace";
const ANSWER = "synthetic answer for the resend trace";

type Step = "ok" | "refused" | "reset" | "503";

function connectRefused(): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4100"), { code: "ECONNREFUSED", errno: -111, syscall: "connect", address: "127.0.0.1", port: 4100 }) });
}
function closedBeforeResponse(): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) });
}

function scripted(...steps: Step[]): { fetch: typeof fetch; sent: () => number } {
  let sent = 0;
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const step = steps[Math.min(sent, steps.length - 1)]!;
    sent += 1;
    if (step === "refused") throw connectRefused();
    if (step === "reset") throw closedBeforeResponse();
    if (step === "503") return new Response(JSON.stringify({ error: { message: "synthetic upstream refusal" } }), { status: 503, headers: { "content-type": "application/json" } });
    if (typeof init?.body === "string" && /"stream":\s*true/.test(init.body)) {
      const chunk = { id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: ANSWER }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }] });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, sent: () => sent };
}

function retrying(fetchImpl: typeof fetch, extra: Partial<ModelRetryOptions> & Record<string, unknown> = {}): ModelProvider {
  const inner = chatCompletionsModel({ id: "trace-model", baseUrl: "http://127.0.0.1:4100/v1", model: "m", apiKey: "k", fetch: fetchImpl });
  return createRetryingModelProvider(inner, { resendGatewayErrorStatus: true, totalRetryBudgetMs: 10_000, baseDelayMs: 0, sleep: async () => {}, ...extra } as ModelRetryOptions);
}

async function run(provider: ModelProvider, streaming: "off" | "required" = "off"): Promise<{ trace: InMemoryTraceSink; error: unknown }> {
  const trace = new InMemoryTraceSink();
  try {
    await runAgent({ name: "resend-trace", instructions: "Answer.", model: provider.id, tools: [] }, PROMPT,
      { providers: [provider], trace, autoTracing: false, journal: false, streaming } as Parameters<typeof runAgent>[2]);
    return { trace, error: undefined };
  } catch (error) {
    return { trace, error };
  }
}

const resent = (trace: InMemoryTraceSink) => trace.events.filter((event) => event.kind === ("model.generate.resent" as typeof event.kind));

describe("generate-path re-send trace events", () => {
  it("a refused connect, then a 503, then 200: two events with the cause, the status, the attempt, the wait and the budget left", async () => {
    const wire = scripted("refused", "503", "ok");
    const { trace, error } = await run(retrying(wire.fetch));
    expect(error).toBeUndefined();
    expect(wire.sent()).toBe(3);
    const events = resent(trace);
    expect(events).toHaveLength(2);
    expect(events[0]!.data).toMatchObject({ providerId: "trace-model", attempt: 1, cause: "connect_refused", wait_ms: 1, gateway_resend_budget_left: 2, retry_budget_left_ms: 9_999 });
    expect(events[1]!.data).toMatchObject({ providerId: "trace-model", attempt: 2, status: 503, wait_ms: 1, retry_budget_left_ms: 9_998 });
    expect(events[0]!.data).not.toHaveProperty("status");
    expect(events[1]!.data).not.toHaveProperty("cause");
  });

  it("the events carry no request or response body", async () => {
    const wire = scripted("refused", "503", "ok");
    const { trace } = await run(retrying(wire.fetch));
    const text = JSON.stringify(resent(trace));
    expect(text).not.toContain(PROMPT);
    expect(text).not.toContain("synthetic upstream refusal");
    expect(text).not.toContain(ANSWER);
    for (const event of resent(trace)) {
      expect(Object.keys(event.data).sort()).toEqual(expect.arrayContaining(["attempt", "providerId", "wait_ms"]));
      expect(event.data).not.toHaveProperty("messages");
      expect(event.data).not.toHaveProperty("error");
    }
  });

  it("a socket closed before any response is recorded with its cause", async () => {
    const wire = scripted("reset", "ok");
    const { trace, error } = await run(retrying(wire.fetch));
    expect(error).toBeUndefined();
    expect(resent(trace).map((event) => event.data)).toEqual([expect.objectContaining({ attempt: 1, cause: "closed_before_response" })]);
  });

  it("with the connection-class backoff, the event carries the class and its wait", async () => {
    const wire = scripted("refused", "ok");
    const { trace, error } = await run(retrying(wire.fetch, { connectionBackoff: {}, random: () => 0 }));
    expect(error).toBeUndefined();
    expect(resent(trace).map((event) => event.data)).toEqual([expect.objectContaining({ attempt: 1, cause: "connect_refused", connection_class: "refused", wait_ms: 1_000 })]);
  });

  it("one event for each re-send, and none for a call that is not sent again", async () => {
    const quiet = await run(retrying(scripted("ok").fetch));
    expect(resent(quiet.trace)).toEqual([]);
    const busy = await run(retrying(scripted("503", "503", "ok").fetch));
    expect(resent(busy.trace).map((event) => event.data.attempt)).toEqual([1, 2]);
  });

  it("a streamed call records its re-sends as stream events, not as generate events", async () => {
    const wire = scripted("refused", "ok");
    const { trace, error } = await run(retrying(wire.fetch), "required");
    expect(error).toBeUndefined();
    expect(wire.sent()).toBe(2);
    expect(resent(trace)).toEqual([]);
  });
});
