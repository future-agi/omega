// The trace's request model is the model the adapter names on the wire, not the registry id an agent selects by.
// OTel GenAI `gen_ai.request.model` is "the name of the GenAI model a request is being made to"; for a route-less
// adapter that is its constructor `model`, while `agent.model` is the provider registry id. Synthetic fetch only.
import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  StructuredResponsesProvider,
  chatCompletionsModel,
  createProviderFromModel,
  toOpenTelemetryGenAISpans,
  type AgentSpec,
  type ModelProvider
} from "./index.js";

const usage = { input_tokens: 5, output_tokens: 2, prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };

/** A synthetic vendor endpoint that answers every shape and records the `model` each request body names. */
function wireFetch(wire: string[]): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: unknown };
    wire.push(String(body.model));
    const path = String(url);
    if (path.endsWith("/messages")) {
      return Response.json({ id: "msg_1", type: "message", role: "assistant", model: "served-snapshot",
        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage });
    }
    if (path.endsWith("/responses")) {
      return Response.json({ id: "resp_1", model: "served-snapshot", status: "completed", output_text: "ok", output: [], usage });
    }
    return Response.json({ id: "chat_1", model: "served-snapshot",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage });
  }) as unknown as typeof fetch;
}

async function traced(provider: ModelProvider) {
  const trace = new InMemoryTraceSink();
  const agent: AgentSpec = { id: "a", name: "A", instructions: "Answer.", model: provider.id };
  await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, streaming: "off" }).run(agent, { input: "hi" });
  const requested = trace.events.find((event) => event.kind === "model.requested")?.data;
  const span = toOpenTelemetryGenAISpans(trace.events).find((item) => item.name.startsWith("chat "));
  return { requested, span };
}

describe("the trace records the model the adapter sends on the wire", () => {
  const cases: ReadonlyArray<readonly [string, (wire: string[]) => ModelProvider, string]> = [
    ["chatCompletionsModel", (wire) => chatCompletionsModel({ id: "gateway", model: "wire-chat-1", apiKey: "k", fetch: wireFetch(wire) }), "wire-chat-1"],
    ["the Anthropic Messages provider", (wire) => new AnthropicMessagesProvider({
      id: "claude-registry", model: "claude-wire-1", authMode: "apiKey", token: () => "k", fetch: wireFetch(wire)
    }), "claude-wire-1"],
    ["the Responses provider", (wire) => new StructuredResponsesProvider({
      id: "responses-registry", model: "wire-responses-1", baseUrl: "https://example.test/v1", apiKey: "k", fetch: wireFetch(wire)
    }), "wire-responses-1"],
    ["createProviderFromModel('openai:...')", (wire) => createProviderFromModel("openai:wire-openai-1", { apiKey: "k", retry: false, fetch: wireFetch(wire) }), "wire-openai-1"],
    ["createProviderFromModel('anthropic:...')", (wire) => createProviderFromModel("anthropic:claude-wire-2", { apiKey: "k", retry: false, fetch: wireFetch(wire) }), "claude-wire-2"],
    ["createProviderFromModel('groq:...') behind its tool-choice recovery and the default retry", (wire) =>
      createProviderFromModel("groq:vendor/wire-groq-1", { apiKey: "k", fetch: wireFetch(wire) }), "vendor/wire-groq-1"]
  ];

  it.each(cases)("%s: gen_ai.request.model and model.requested.requestModel name the wire model", async (_name, build, expected) => {
    const wire: string[] = [];
    const provider = build(wire);
    expect(provider.id).not.toBe(expected);

    const { requested, span } = await traced(provider);

    expect(wire).toEqual([expected]);
    expect(requested).toMatchObject({ model: provider.id, providerId: provider.id, requestModel: expected });
    expect(span?.name).toBe(`chat ${expected}`);
    expect(span?.attributes["gen_ai.request.model"]).toBe(expected);
  });

  it("CONTROL: a declared route still names the request model", async () => {
    const wire: string[] = [];
    const adapter = chatCompletionsModel({ id: "routed", model: "wire-chat-2", apiKey: "k", fetch: wireFetch(wire) });
    const routed: ModelProvider = {
      id: adapter.id,
      supports: adapter.supports,
      route: { providerId: "vertex", endpointId: "openai-compat", modelId: "route-model-1" },
      generate: (request) => adapter.generate(request)
    };

    const { requested, span } = await traced(routed);

    expect(wire).toEqual(["wire-chat-2"]);
    expect(requested).toMatchObject({ model: "routed", requestModel: "route-model-1" });
    expect(span?.attributes["gen_ai.request.model"]).toBe("route-model-1");
  });

  it("CONTROL: a provider that declares neither keeps the registry id as the request model", async () => {
    const custom: ModelProvider = { id: "custom-registry", supports: ["text"], generate: async () => ({ content: "ok" }) };

    const { requested, span } = await traced(custom);

    expect(requested).toMatchObject({ model: "custom-registry" });
    expect(requested).not.toHaveProperty("requestModel");
    expect(span?.attributes["gen_ai.request.model"]).toBe("custom-registry");
  });
});
