import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, RuntimeContextManager, StructuredResponsesProvider, ToolRegistry, defineTool,
  type AgentSpec, type Message, type MonitorThresholds, type ModelRequest
} from "./index.js";

// previous_response_id chaining: provider request field, then the runtime option `responsesChaining`.
// Deterministic wire fixtures: a fake fetch, no network.

const agent: AgentSpec = { id: "a", name: "a", instructions: "Be brief.", model: "responses", sandbox: { mode: "none" } };
const messages: Message[] = [
  { role: "system", content: "Be brief." },
  { role: "user", content: "first" },
  { role: "assistant", content: "answer" },
  { role: "user", content: "second" }
];
const request = (extra: Record<string, unknown> = {}): ModelRequest => ({ agent, messages, tools: [], modalities: ["text"], ...extra } as never);
const text = (id: string, content = "ok") => ({ id, object: "response", status: "completed", model: "m", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: content }] }] });
const toolCall = (id: string, callId: string) => ({ id, object: "response", status: "completed", model: "m", output: [{ type: "function_call", call_id: callId, name: "ping", arguments: "{}" }] });

describe("Responses provider previousResponseId", () => {
  const build = (extra: Record<string, unknown> = {}, reply: (body: any, n: number) => Response = () => Response.json(text("resp_2"))) => {
    const bodies: Record<string, any>[] = [];
    const provider = new StructuredResponsesProvider({
      id: "p", model: "m", baseUrl: "https://example.test/v1", apiKey: "k", ...extra,
      fetch: async (_url: unknown, init?: RequestInit) => { const body = JSON.parse(String(init?.body)); bodies.push(body); return reply(body, bodies.length); }
    } as never);
    return { provider, bodies };
  };

  it("sends previous_response_id and only the messages from newMessagesFrom, keeping the instructions", async () => {
    const { provider, bodies } = build();
    const response = await provider.generate(request({ responsesChain: { previousResponseId: "resp_x", newMessagesFrom: 3 } }));
    expect(bodies[0]?.previous_response_id).toBe("resp_x");
    expect(bodies[0]?.instructions).toBe("Be brief.");
    expect(bodies[0]?.input).toEqual([{ role: "user", content: "second" }]);
    expect(response.metadata).toMatchObject({ providerResponseId: "resp_2", responsesChain: { mode: "chained" } });
  });

  it("sends the whole history with no chain, and exposes the response id", async () => {
    const { provider, bodies } = build();
    const response = await provider.generate(request({ responsesChain: {} }));
    expect("previous_response_id" in bodies[0]!).toBe(false);
    expect(bodies[0]?.input).toHaveLength(3);
    expect(response.metadata?.providerResponseId).toBe("resp_2");
    expect(response.metadata?.responsesChain).toBeUndefined();
    // Without the field the response carries no id: the default response is unchanged.
    expect((await provider.generate(request())).metadata).toBeUndefined();
  });

  it("sends the whole history once more when the id is rejected (404 or 400 naming it)", async () => {
    for (const status of [404, 400]) {
      const { provider, bodies } = build({}, (body) => "previous_response_id" in body
        ? Response.json({ error: { message: "Previous response with id 'resp_x' not found. param: previous_response_id" } }, { status })
        : Response.json(text("resp_3")));
      const response = await provider.generate(request({ responsesChain: { previousResponseId: "resp_x", newMessagesFrom: 3 } }));
      expect(bodies.map((body) => "previous_response_id" in body)).toEqual([true, false]);
      expect(bodies[1]?.input).toHaveLength(3);
      expect(response.metadata).toMatchObject({ responsesChain: { mode: "full", reason: "previous_response_rejected" } });
    }
  });

  it("refuses a chained call with store: false", async () => {
    const { provider, bodies } = build({ store: false });
    await expect(provider.generate(request({ responsesChain: { previousResponseId: "resp_x", newMessagesFrom: 3 } }))).rejects.toThrow(/store: false/);
    expect(bodies).toHaveLength(0);
  });

  it("refuses a malformed chain", async () => {
    const { provider } = build();
    await expect(provider.generate(request({ responsesChain: { previousResponseId: "", newMessagesFrom: 3 } }))).rejects.toThrow(/responsesChain/);
    await expect(provider.generate(request({ responsesChain: { previousResponseId: "r", newMessagesFrom: 9 } }))).rejects.toThrow(/responsesChain/);
  });
});

describe("runtime responsesChaining", () => {
  const ping = defineTool({ name: "ping", description: "d", inputSchema: { type: "object", properties: {} }, execute: async () => ({ pong: true }) });
  const spec: AgentSpec = { id: "chain", name: "chain", instructions: "Use ping.", model: "chain-responses", tools: ["ping"] };

  /** Replies in order; a reply may be a function of the request body. */
  function rig(replies: ((body: any) => Response)[], options: Record<string, unknown> = {}, providerOptions: Record<string, unknown> = {}) {
    const bodies: Record<string, any>[] = [];
    const trace = new InMemoryTraceSink();
    const provider = new StructuredResponsesProvider({
      id: "chain-responses", model: "m", baseUrl: "https://example.test/v1", apiKey: "k", ...providerOptions,
      fetch: async (_url: unknown, init?: RequestInit) => { const body = JSON.parse(String(init?.body)); bodies.push(body); return replies[bodies.length - 1]!(body); }
    } as never);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(ping), trace, streaming: "off", maxTurns: 6, ...options } as never);
    return { bodies, trace, runtime };
  }
  const fallbacks = async (trace: InMemoryTraceSink) => (await trace.list?.() ?? (trace as any).events ?? []).filter((event: any) => event.kind === "model.responses_chain.fallback");

  it("sends call 1's response id and only the tool-result items on call 2", async () => {
    const { bodies, runtime } = rig([() => Response.json(toolCall("resp_1", "c1")), () => Response.json(text("resp_2", "done"))], { responsesChaining: true });
    const out = await runtime.run(spec, { input: "go" });
    expect(out.content).toBe("done");
    expect("previous_response_id" in bodies[0]!).toBe(false);
    expect(bodies[1]?.previous_response_id).toBe("resp_1");
    expect(bodies[1]?.input).toHaveLength(1);
    expect(bodies[1]?.input[0]).toMatchObject({ type: "function_call_output", call_id: "c1" });
  });

  it("leaves every request body as it is with chaining off", async () => {
    const replies = [() => Response.json(toolCall("resp_1", "c1")), () => Response.json(text("resp_2", "done"))];
    const off = rig(replies);
    await off.runtime.run(spec, { input: "go" });
    expect(off.bodies.every((body) => !("previous_response_id" in body))).toBe(true);
    expect(off.bodies[1]?.input.map((item: any) => item.type ?? item.role)).toEqual(["user", "function_call", "function_call_output"]);
  });

  it("sends the whole history for the call after a compaction and records the fallback", async () => {
    const compactOnly: MonitorThresholds = { compactAtTokenFraction: 0.0001, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 1_000_000, stallTurns: 1_000_000, maxFreshStarts: 0 };
    const history: Message[] = Array.from({ length: 14 }, (_, k) => ({ role: k % 2 === 0 ? "user" : "assistant", content: `filler line ${k} `.repeat(30) }) as Message);
    const { bodies, runtime, trace } = rig(
      [() => Response.json(toolCall("resp_1", "c1")), () => Response.json(toolCall("resp_2", "c2")), () => Response.json(text("resp_3", "done"))],
      { responsesChaining: true, contextManager: new RuntimeContextManager({ thresholds: compactOnly, windowMax: 100_000, compactionKeepRecent: 2, transcriptSummarizer: async () => "PROGRESS: summary." }) }
    );
    await runtime.run(spec, { input: "go", history, sessionId: "s" });
    const chained = bodies.map((body) => body.previous_response_id as string | undefined);
    expect(chained[0]).toBeUndefined();
    // A compaction rewrote earlier messages somewhere in the run: that call sent more than the new items and no id.
    const full = bodies.findIndex((body, index) => index > 0 && body.previous_response_id === undefined);
    expect(full).toBeGreaterThan(0);
    expect(bodies[full]?.input.length).toBeGreaterThan(1);
    expect((await fallbacks(trace)).map((event: any) => event.data?.reason)).toContain("history_rewritten");
  });

  it("sends the whole history once after a 404 on the id and chains again after it", async () => {
    const { bodies, runtime, trace } = rig([
      () => Response.json(toolCall("resp_1", "c1")),
      (body) => body.previous_response_id !== undefined ? Response.json({ error: { message: "previous_response_id not found" } }, { status: 404 }) : Response.json(text("x")),
      () => Response.json(toolCall("resp_2", "c2")),
      () => Response.json(text("resp_3", "done"))
    ], { responsesChaining: true });
    const out = await runtime.run(spec, { input: "go" });
    expect(out.content).toBe("done");
    expect(bodies.map((body) => body.previous_response_id)).toEqual([undefined, "resp_1", undefined, "resp_2"]);
    expect((await fallbacks(trace)).map((event: any) => event.data?.reason)).toEqual(["previous_response_rejected"]);
  });

  it("refuses chaining with store: false before the chained call is sent", async () => {
    const { bodies, runtime } = rig([() => Response.json(toolCall("resp_1", "c1")), () => Response.json(text("resp_2"))], { responsesChaining: true }, { store: false });
    await expect(runtime.run(spec, { input: "go" })).rejects.toThrow(/store: false/);
    expect(bodies).toHaveLength(1);
  });
});

describe("ResponsesChainTracker", () => {
  const spec = { id: "t", name: "t", instructions: "x", model: "m" } as AgentSpec;
  const ask = (messages: Message[]): ModelRequest => ({ agent: spec, messages, tools: [], modalities: ["text"] } as never);
  const user: Message = { role: "user", content: "go" };
  const answered = { content: "", toolCalls: [{ id: "c1", name: "ping", arguments: {} }], metadata: { providerResponseId: "resp_1" } };
  const answerMessage: Message = { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "ping", arguments: {} }] } as Message;
  const toolMessage: Message = { role: "tool", content: "{}", toolCallId: "c1", name: "ping" } as Message;

  it("chains when the next request carries the answer as the model gave it", async () => {
    const { ResponsesChainTracker } = await import("./openai-responses-state.js");
    const tracker = new ResponsesChainTracker();
    tracker.record("p", ask([user]), answered as never);
    expect(tracker.plan("p", ask([user, answerMessage, toolMessage]))).toEqual({ chain: { previousResponseId: "resp_1", newMessagesFrom: 2 } });
  });

  it("sends the whole history when the answer was edited after the model gave it", async () => {
    const { ResponsesChainTracker } = await import("./openai-responses-state.js");
    for (const edited of [
      { ...answerMessage, content: "[redacted]" },
      { ...answerMessage, toolCalls: [{ id: "c1", name: "other", arguments: {} }] }
    ] as Message[]) {
      const tracker = new ResponsesChainTracker();
      tracker.record("p", ask([user]), answered as never);
      expect(tracker.plan("p", ask([user, edited, toolMessage]))).toEqual({ fallback: "history_rewritten" });
    }
  });
});

describe("Responses provider: both refusals in one call", () => {
  it("drops the chain, then the retention field, when OpenAI refuses them in turn", async () => {
    const bodies: Record<string, any>[] = [];
    const provider = new StructuredResponsesProvider({
      id: "p", model: "gpt-5.1", baseUrl: "https://api.openai.com/v1", apiKey: "k",
      fetch: async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        if ("previous_response_id" in body) return Response.json({ error: { message: "previous_response_id not found" } }, { status: 404 });
        if ("prompt_cache_retention" in body) return Response.json({ error: { message: "prompt_cache_retention is not allowed" } }, { status: 400 });
        return Response.json(text("resp_9"));
      }
    } as never);
    const response = await provider.generate(request({ responsesChain: { previousResponseId: "resp_x", newMessagesFrom: 3 } }));
    expect(bodies.map((body) => [("previous_response_id" in body), ("prompt_cache_retention" in body)])).toEqual([[true, true], [false, true], [false, false]]);
    expect(response.metadata).toMatchObject({ providerResponseId: "resp_9", responsesChain: { mode: "full", reason: "previous_response_rejected" } });
  });
});
