import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  OmegaRuntime,
  ProviderRegistry,
  StructuredResponsesProvider,
  ToolRegistry,
  codexResponsesTransportFlags,
  type AgentSpec
} from "./index.js";

type Body = Record<string, any>;
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC-opaque-123" };
// What a reasoning model returns when `include: ["reasoning.encrypted_content"]` was not asked for.
const bareReasoning = { type: "reasoning", id: "rs_1", summary: [] };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "add", arguments: "{\"a\":2,\"b\":3}" };

function sse(events: readonly Record<string, unknown>[]): Response {
  const body = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function toolLoopFetch(bodies: Body[], reasoningItem: Body = reasoning): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    const stream = body.stream === true;
    if (bodies.length > 1) {
      const done = { id: "resp_2", status: "completed", output_text: "5", output: [], usage: { input_tokens: 30, output_tokens: 1 } };
      return stream
        ? sse([
            { type: "response.output_text.delta", delta: "5" },
            { type: "response.completed", response: done }
          ])
        : Response.json(done);
    }
    const first = { id: "resp_1", status: "completed", output: [reasoningItem, call], usage: { input_tokens: 10, output_tokens: 20 } };
    return stream
      ? sse([
          { type: "response.output_item.done", output_index: 0, item: reasoningItem },
          { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
          { type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_1", arguments: call.arguments },
          { type: "response.output_item.done", output_index: 1, item: call },
          { type: "response.completed", response: first }
        ])
      : Response.json(first);
  }) as typeof fetch;
}

function tools(): ToolRegistry {
  return new ToolRegistry().register({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
    annotations: { readOnly: true, approval: { mode: "never", reason: "Hermetic fixture." } },
    execute: (args) => ({ sum: Number(args.a) + Number(args.b) })
  });
}

const agent: AgentSpec = { id: "reasoner", name: "Reasoner", instructions: "Add.", model: "responses", tools: ["add"], sandbox: { mode: "none" } };

describe("Responses reasoning items across tool turns", () => {
  it.each([
    ["generate()", "off"],
    ["stream()", "required"]
  ] as const)("replays the first reply's reasoning item before its function call via %s", async (_label, streaming) => {
    const bodies: Body[] = [];
    const provider = new StructuredResponsesProvider({
      id: "responses",
      model: "gpt-5.5",
      baseUrl: "https://example.test/v1",
      reasoningEffort: "medium",
      store: false,
      fetch: toolLoopFetch(bodies)
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: tools(), streaming, maxTurns: 4 });

    const out = await runtime.run(agent, { input: "What is 2+3?", sessionId: `responses-reasoning-${streaming}` });

    expect(out.content).toBe("5");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.include).toEqual(["reasoning.encrypted_content"]);
    const input = bodies[1]!.input as Body[];
    const reasoningAt = input.findIndex((item) => item.type === "reasoning");
    const callAt = input.findIndex((item) => item.type === "function_call");
    expect(input[reasoningAt]).toEqual(reasoning);
    expect(reasoningAt).toBeGreaterThanOrEqual(0);
    expect(reasoningAt).toBeLessThan(callAt);
  });

  it.each([
    ["generate()", "off"],
    ["stream()", "required"]
  ] as const)(
    "with store:false and no reasoning effort, drops a reasoning item that has no encrypted content via %s",
    async (_label, streaming) => {
      const bodies: Body[] = [];
      const provider = new StructuredResponsesProvider({
        id: "responses",
        model: "gpt-6-luna",
        baseUrl: "https://example.test/v1",
        store: false,
        fetch: toolLoopFetch(bodies, bareReasoning)
      });
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: tools(), streaming, maxTurns: 4 });

      const out = await runtime.run(agent, { input: "What is 2+3?", sessionId: `responses-bare-reasoning-${streaming}` });

      expect(out.content).toBe("5");
      expect(bodies).toHaveLength(2);
      // Unstored, a bare `rs_` id cannot be resolved by the API: it must not be sent back.
      expect(bodies[0]).not.toHaveProperty("include");
      const input = bodies[1]!.input as Body[];
      expect(input.some((item) => item.type === "reasoning")).toBe(false);
      expect(input.some((item) => item.type === "function_call" && item.call_id === "call_1")).toBe(true);
    }
  );

  it("asks a ChatGPT-account Codex reasoning model for encrypted reasoning without a reasoning effort", async () => {
    const bodies: Body[] = [];
    const provider = new StructuredResponsesProvider({
      id: "responses",
      model: "gpt-6-luna",
      baseUrl: "https://example.test/v1",
      ...codexResponsesTransportFlags("gpt-6-luna"),
      fetch: toolLoopFetch(bodies)
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: tools(), streaming: "off", maxTurns: 4 });

    const out = await runtime.run(agent, { input: "What is 2+3?", sessionId: "responses-codex-reasoning" });

    expect(out.content).toBe("5");
    expect(bodies[0]!.store).toBe(false);
    expect(bodies[0]).not.toHaveProperty("reasoning");
    expect(bodies[0]!.include).toEqual(["reasoning.encrypted_content"]);
    expect((bodies[1]!.input as Body[]).find((item) => item.type === "reasoning")).toEqual(reasoning);
  });

  it("on the Codex flags, still drops a reasoning item the server returned without encrypted content", async () => {
    const bodies: Body[] = [];
    const provider = new StructuredResponsesProvider({
      id: "responses",
      model: "gpt-6-luna",
      baseUrl: "https://example.test/v1",
      ...codexResponsesTransportFlags("gpt-6-luna"),
      fetch: toolLoopFetch(bodies, bareReasoning)
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: tools(), streaming: "off", maxTurns: 4 });

    await runtime.run(agent, { input: "What is 2+3?", sessionId: "responses-codex-bare-reasoning" });

    expect((bodies[1]!.input as Body[]).some((item) => item.type === "reasoning")).toBe(false);
  });

  it("replays a bare reasoning item when responses are stored, where the API resolves its id", async () => {
    const bodies: Body[] = [];
    const provider = new StructuredResponsesProvider({
      id: "responses",
      model: "gpt-5.5",
      baseUrl: "https://example.test/v1",
      fetch: toolLoopFetch(bodies, bareReasoning)
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: tools(), streaming: "off", maxTurns: 4 });

    await runtime.run(agent, { input: "What is 2+3?", sessionId: "responses-stored-bare-reasoning" });

    expect(bodies[0]).not.toHaveProperty("include");
    expect((bodies[1]!.input as Body[]).find((item) => item.type === "reasoning")).toEqual(bareReasoning);
  });

  it("sends no include field when the provider stores responses", async () => {
    let body: Body | undefined;
    const provider = new StructuredResponsesProvider({
      id: "r",
      model: "gpt-5.5",
      baseUrl: "https://example.test/v1",
      reasoningEffort: "low",
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body)) as Body;
        return Response.json({ id: "x", output_text: "ok", output: [] });
      }) as typeof fetch
    });
    await provider.generate({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });
    expect(body).not.toHaveProperty("include");
  });

  it("never forwards Responses reasoning items to a chat-completions server", async () => {
    const bodies: Body[] = [];
    const chat = new ChatCompletionsCompatibleProvider({
      id: "chat",
      model: "m",
      baseUrl: "http://fake.test/v1",
      apiKey: "k",
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Body);
        return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "5" }, finish_reason: "stop" }] });
      }) as typeof fetch
    });
    await chat.generate({
      agent,
      modalities: ["text"],
      tools: [],
      messages: [
        { role: "user", content: "2+3" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "add", arguments: { a: 2, b: 3 }, providerMetadata: { openaiResponses: { reasoning: [reasoning] } } }]
        },
        { role: "tool", toolCallId: "call_1", name: "add", content: "{\"sum\":5}" }
      ]
    });
    expect(JSON.stringify(bodies[0])).not.toContain("ENC-opaque-123");
  });
});
