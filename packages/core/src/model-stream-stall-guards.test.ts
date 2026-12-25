// The stream-stall resend keeps the replay vetoes of the stream-cut grant and waits the connection-class floor:
// - a stall is not sent again when the request body carries a provider-executed tool, grants a remote MCP approval,
//   or was not seen, or when the caller marked the request non-idempotent;
// - a plain request is sent again once, after a wait of 1 s plus up to half of that again, which ends on abort and
//   is clamped to the caller's maxDelayMs;
// - a stall after model output counts as output for the stream-cut grant: a later cut of the call is not sent again.
import { describe, expect, it } from "vitest";
import { createRetryingModelProvider, isModelTransportFinal, type ModelRetryOptions } from "./model-retry.js";
import { ModelStreamStalledError } from "./model-stream-stall.js";
import { trackModelFetch } from "./model-no-send.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

type Step = "stall" | "stall-after-output" | "cut" | "ok";

const PLAIN = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
const PROVIDER_TOOL = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], web_search_options: { search_context_size: "low" } });
const APPROVAL = JSON.stringify({ model: "m", input: [{ type: "mcp_approval_response", approval_request_id: "a1", approve: true }] });

/** A provider whose stream posts `body` through a tracked fetch (or posts nothing when it is undefined), then follows `plan`. */
function scripted(body: string | undefined, ...plan: Step[]): { provider: ModelProvider; sent: () => number } {
  let sent = 0;
  const tracked = trackModelFetch((async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch);
  const provider: ModelProvider = {
    id: "stall-guard",
    supports: ["text"],
    async generate() { return { content: "ok" }; },
    async *stream() {
      const step = plan[Math.min(sent, plan.length - 1)]!;
      sent += 1;
      if (body !== undefined) await tracked("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body });
      if (step === "stall") throw new ModelStreamStalledError({ phase: "idle", afterMs: 150, providerId: "stall-guard" });
      if (step === "stall-after-output") {
        yield { kind: "model.stream.delta", content: "partial" } as ModelStreamEvent;
        throw new ModelStreamStalledError({ phase: "idle", afterMs: 150, providerId: "stall-guard" });
      }
      if (step === "cut") throw new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }) });
      yield { kind: "model.stream.delta", content: "ok" } as ModelStreamEvent;
      yield { kind: "model.stream.completed", response: { content: "ok" } } as ModelStreamEvent;
    }
  };
  return { provider, sent: () => sent };
}

const request = (extra: Record<string, unknown> = {}): ModelRequest =>
  ({ agent: { name: "stall", instructions: "", model: "stall-guard" }, messages: [{ role: "user", content: "hi" }], tools: [], ...extra }) as unknown as ModelRequest;

function retrying(provider: ModelProvider, waits: number[], extra: Partial<ModelRetryOptions> = {}): ModelProvider {
  return createRetryingModelProvider(provider, { random: () => 0, sleep: async (ms: number) => { waits.push(ms); }, ...extra } as ModelRetryOptions);
}

async function drain(provider: ModelProvider, req = request()): Promise<{ events: ModelStreamEvent[]; error: unknown }> {
  const events: ModelStreamEvent[] = [];
  try {
    for await (const event of provider.stream!(req)) events.push(event);
    return { events, error: undefined };
  } catch (error) {
    return { events, error };
  }
}

const stallStatus = (events: ModelStreamEvent[]) => events.filter((event) => event.kind === "model.stream.retracted" &&
  (event as { metadata?: { code?: unknown } }).metadata?.code === "MODEL_STREAM_STALLED");

describe("stream-stall resend guards", () => {
  it("a plain request is sent again once, after the connection-class floor wait", async () => {
    const wire = scripted(PLAIN, "stall", "ok");
    const waits: number[] = [];
    const { events, error } = await drain(retrying(wire.provider, waits));
    expect(error).toBeUndefined();
    expect(wire.sent()).toBe(2);
    expect(stallStatus(events)).toHaveLength(1);
    expect(waits).toEqual([1_000]);
  });

  it("the floor wait carries jitter of up to half the floor", async () => {
    const wire = scripted(PLAIN, "stall", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits, { random: () => 0.999 }));
    expect(error).toBeUndefined();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(1_000);
    expect(waits[0]).toBeLessThanOrEqual(1_500);
  });

  it("a caller's lower maxDelayMs caps the floor wait", async () => {
    const wire = scripted(PLAIN, "stall", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits, { maxDelayMs: 300 }));
    expect(error).toBeUndefined();
    expect(waits).toEqual([300]);
  });

  it("the floor wait is clamped to the remaining totalRetryBudgetMs", async () => {
    const wire = scripted(PLAIN, "stall", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits, { totalRetryBudgetMs: 1_200 }));
    expect(error).toBeUndefined();
    expect(waits).toEqual([1_000]);
    const short = scripted(PLAIN, "stall", "ok");
    const shortWaits: number[] = [];
    const clamped = await drain(retrying(short.provider, shortWaits, { totalRetryBudgetMs: 400 }));
    expect(clamped.error).toBeUndefined();
    expect(shortWaits).toEqual([400]);
  });

  it("an abort during the floor wait ends the call promptly", async () => {
    const wire = scripted(PLAIN, "stall", "ok");
    const controller = new AbortController();
    let waited = false;
    const provider = createRetryingModelProvider(wire.provider, { random: () => 0, sleep: () => { waited = true; return new Promise<void>(() => undefined); } } as ModelRetryOptions);
    const events: ModelStreamEvent[] = [];
    let error: unknown;
    try {
      for await (const event of provider.stream!(request({ signal: controller.signal }))) {
        events.push(event);
        if (event.kind === "model.stream.retracted") setTimeout(() => controller.abort(new Error("caller aborted")), 5);
      }
    } catch (caught) {
      error = caught;
    }
    expect(waited).toBe(true);
    expect((error as Error).message).toBe("caller aborted");
    expect(wire.sent()).toBe(1);
  });

  it("a stall whose request body carries a provider-executed tool is not sent again", async () => {
    const wire = scripted(PROVIDER_TOOL, "stall", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits));
    expect(error).toBeInstanceOf(ModelStreamStalledError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(wire.sent()).toBe(1);
  });

  it("a stall whose request body has only tools that run here is sent again, Anthropic's typed ones too", async () => {
    const typed = [
      { type: "bash_20250124", name: "bash" },
      { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
      { type: "memory_20250818", name: "memory" },
    ];
    for (const [tools, sends] of [
      [typed, 2],
      [[...typed, { type: "web_search_20250305", name: "web_search" }], 1],
      [[{ type: "bash_20250124", name: "web_search" }], 1],
      [[{ type: "code_execution_20250825", name: "code_execution" }], 1],
    ] as const) {
      const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], tools });
      for (const failure of ["stall", "cut"] as const) {
        const { provider, sent } = scripted(body, failure, "ok");
        await drain(retrying(provider, [], { resendStreamCutBeforeOutput: true }));
        expect(sent(), `${failure} ${JSON.stringify(tools)}`).toBe(sends);
      }
    }
  });

  it("a stall whose request body grants a remote MCP approval is not sent again", async () => {
    const wire = scripted(APPROVAL, "stall", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits));
    expect(error).toBeInstanceOf(ModelStreamStalledError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(wire.sent()).toBe(1);
  });

  it("a stall whose request body was not seen is not sent again", async () => {
    const wire = scripted(undefined, "stall", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits));
    expect(error).toBeInstanceOf(ModelStreamStalledError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(wire.sent()).toBe(1);
  });

  it("a stall of a request marked non-idempotent is not sent again", async () => {
    const wire = scripted(PLAIN, "stall", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits), request({ metadata: { idempotent: false } }));
    expect(error).toBeInstanceOf(ModelStreamStalledError);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(wire.sent()).toBe(1);
  });

  it("after a stall that followed model output, a later cut of the call is not sent again", async () => {
    const wire = scripted(PLAIN, "stall-after-output", "cut", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits, { resendStreamCutBeforeOutput: true, maxRetries: 3 }));
    expect(isModelTransportFinal(error)).toBe(true);
    expect(wire.sent()).toBe(2);
  });

  it("a stall before any output leaves the stream-cut grant to a later cut", async () => {
    const wire = scripted(PLAIN, "stall", "cut", "ok");
    const waits: number[] = [];
    const { error } = await drain(retrying(wire.provider, waits, { resendStreamCutBeforeOutput: true, maxRetries: 3 }));
    expect(error).toBeUndefined();
    expect(wire.sent()).toBe(3);
  });
});
