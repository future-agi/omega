import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OTEL_SPAN_ATTRIBUTE_ALLOWLIST,
  OmegaRuntime,
  ProviderRegistry,
  toOpenTelemetryGenAISpans,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse
} from "./index.js";

class UsageProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  constructor(readonly id: string, readonly route?: ModelProvider["route"], private readonly raw?: unknown) {}
  async generate(): Promise<ModelResponse> {
    return { content: "ok", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 }, ...(this.raw !== undefined ? { raw: this.raw } : {}) };
  }
}

async function chatSpan(provider: ModelProvider) {
  const trace = new InMemoryTraceSink();
  const agent: AgentSpec = { id: "a", name: "A", instructions: "Answer.", model: provider.id };
  await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace }).run(agent, { input: "hi" });
  const span = toOpenTelemetryGenAISpans(trace.events).find((item) => item.name.startsWith("chat "));
  return { span, trace };
}

describe("exported chat spans carry usage and the vendor model", () => {
  it("maps usage, the vendor and the response model to the GenAI attributes", async () => {
    const { span, trace } = await chatSpan(new UsageProvider("acme:fast-1"));

    expect(span?.attributes).toMatchObject({
      "gen_ai.provider.name": "acme",
      "gen_ai.request.model": "acme:fast-1",
      "gen_ai.response.model": "fast-1",
      "gen_ai.usage.input_tokens": 120,
      "gen_ai.usage.output_tokens": 30,
      "gen_ai.usage.total_tokens": 150
    });
    expect(trace.events.find((event) => event.kind === "model.responded")?.data).toMatchObject({
      providerName: "acme",
      responseModel: "fast-1",
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 }
    });
  });

  it("prefers the provider's declared route identity", async () => {
    const { span } = await chatSpan(
      new UsageProvider("my-gateway", { providerId: "vertex", endpointId: "openai-compat", modelId: "gemini-3.5-flash" })
    );

    expect(span?.attributes).toMatchObject({
      "gen_ai.provider.name": "vertex",
      "gen_ai.response.model": "gemini-3.5-flash"
    });
  });

  it("names the declared route model as the request model, keeping the registry id on the event", async () => {
    const { span, trace } = await chatSpan(
      new UsageProvider("my-gateway", { providerId: "vertex", endpointId: "openai-compat", modelId: "gemini-3.5-flash" })
    );

    expect(span?.name).toBe("chat gemini-3.5-flash");
    expect(span?.attributes["gen_ai.request.model"]).toBe("gemini-3.5-flash");
    expect(trace.events.find((event) => event.kind === "model.requested")?.data).toMatchObject({
      model: "my-gateway", providerId: "my-gateway", requestModel: "gemini-3.5-flash"
    });
  });

  it.each([
    ["Chat Completions / Anthropic / Responses", { model: "fast-1-2026-01-01" }, "fast-1-2026-01-01"],
    ["Gemini", { modelVersion: "gemini-3.5-flash-001" }, "gemini-3.5-flash-001"],
    ["a model router's providerRaw", { modelRouter: { providerId: "acme:fast-1" }, providerRaw: { model: "fast-1-snapshot" } }, "fast-1-snapshot"],
    ["a Bedrock-style id", { model: "anthropic.claude-3-5-sonnet-20241022-v2:0" }, "anthropic.claude-3-5-sonnet-20241022-v2:0"],
    ["a Vertex-style id", { model: "claude-3-5-sonnet-v2@20241022" }, "claude-3-5-sonnet-v2@20241022"],
    ["a path-style id", { model: "accounts/fireworks/models/llama-v3p1-8b" }, "accounts/fireworks/models/llama-v3p1-8b"]
  ])("prefers the model the provider reported (%s)", async (_name, raw, expected) => {
    const { span } = await chatSpan(new UsageProvider("acme:fast-1", undefined, raw));

    expect(span?.attributes).toMatchObject({ "gen_ai.provider.name": "acme", "gen_ai.response.model": expected });
  });

  it.each([
    ["not a string", { model: 42 }],
    ["empty", { model: "" }],
    ["with whitespace", { model: "fast 1" }],
    ["over 200 characters", { model: "m".repeat(201) }],
    // A compatible gateway's raw.model is unchecked text: credential and content shapes never reach the exporter.
    ["a credential-bearing URL", { model: "https://user:pw@gateway.invalid/v1" }],
    ["userinfo before a host", { model: "user:pw@gateway.invalid" }],
    ["an API key shape", { model: "sk" + "-test-" + "F".repeat(24) }],
    ["a key=value pair", { model: "token=abc123" }],
    ["JSON-ish content", { model: "{\"prompt\":\"hi\"}" }]
  ])("CONTROL: ignores a reported model that is %s", async (_name, raw) => {
    const { span } = await chatSpan(new UsageProvider("acme:fast-1", undefined, raw));

    expect(span?.attributes["gen_ai.response.model"]).toBe("fast-1");
  });

  it("every new attribute passes the OTLP egress allowlist", () => {
    for (const key of ["gen_ai.provider.name", "gen_ai.response.model", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.total_tokens"]) {
      expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key)).toBe(true);
    }
  });
});
