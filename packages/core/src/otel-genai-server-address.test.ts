import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, chatCompletionsModel, createOmega } from "./framework.js";
import { AnthropicMessagesProvider, StructuredResponsesProvider, createProviderFromModel, withModelProviderOperationDeadline } from "./models.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { createBedrockProvider, type BedrockProviderOptions } from "./bedrock-provider.js";
import { createCohereChatProvider } from "./cohere-chat.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { createSapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createWatsonxChatProvider } from "./watsonx-chat.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, type OmegaSpendBudgetPolicy } from "./spend-budget.js";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { OtelEgressSink } from "./otel-egress.js";
import type { OtlpSpan } from "./otel-export.js";
import { InMemoryTraceSink, toOpenTelemetryGenAISpans } from "./tracing.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, ModelProvider, TraceEvent } from "./types.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const chatReply = () => json({ id: "reply", model: "fixture", choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] });
const anthropicReply = () => json({ id: "reply", model: "fixture", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" });
const bedrockReply = () => json({ output: { message: { role: "assistant", content: [{ text: "done" }] } }, stopReason: "end_turn" });
const cohereReply = () => json({ message: { role: "assistant", content: [{ type: "text", text: "done" }] }, finish_reason: "COMPLETE" });
const ollamaReply = () => json({ message: { role: "assistant", content: "done" }, done: true });
const sapReply = () => json({ final_result: { choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] } });
const geminiReply = () => json({ candidates: [{ content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" }] });
const nativeHttpCases: Array<{
  name: string; address: string; port: number; reply: () => Response;
  build: (fetch: typeof globalThis.fetch, baseUrl?: string) => ModelProvider;
}> = [
  { name: "Bedrock", address: "bedrock-runtime.eu-west-1.amazonaws.com", port: 443, reply: bedrockReply,
    build: (fetch, endpoint) => createBedrockProvider({ model: "amazon.nova-pro-v1:0", region: "eu-west-1", apiKey: "fixture-key", env: {}, fetch,
      ...(endpoint === undefined ? {} : { endpoint }) }) },
  { name: "Cohere", address: "api.cohere.com", port: 443, reply: cohereReply,
    build: (fetch, baseUrl) => createCohereChatProvider({ model: "fixture", fetch, ...(baseUrl === undefined ? {} : { baseUrl }) }) },
  { name: "Ollama", address: "localhost", port: 11434, reply: ollamaReply,
    build: (fetch, baseUrl) => createOllamaChatProvider({ model: "fixture", fetch, ...(baseUrl === undefined ? {} : { baseUrl }) }) },
  { name: "SAP AI Core", address: "sap.example.test", port: 443, reply: sapReply,
    build: (fetch, apiUrl) => createSapAiCoreChatProvider({ model: "fixture", token: () => "fixture-key", apiUrl: apiUrl ?? "https://sap.example.test",
      deploymentId: "fixture-deployment", fetch }) },
  { name: "watsonx", address: "us-south.ml.cloud.ibm.com", port: 443, reply: chatReply,
    build: (fetch, baseUrl) => createWatsonxChatProvider({ model: "fixture", projectId: "fixture-project", token: () => "fixture-key", fetch,
      ...(baseUrl === undefined ? {} : { baseUrl }) }) },
  { name: "Azure OpenAI", address: "azure.example.test", port: 443, reply: chatReply,
    build: (fetch, endpoint) => createAzureOpenAIProvider({ deployment: "fixture", endpoint: endpoint ?? "https://azure.example.test", fetch }) }
];
const formats = ["OTLP", "Future AGI"] as const;
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function run(model: ModelProvider, spendBudget?: OmegaSpendBudgetPolicy) {
  const trace = new InMemoryTraceSink();
  const assistant = agent({ id: "server-address", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
  await createOmega({ providers: [model], agents: [assistant], trace, streaming: "off", contextCapture: "off",
    ...(spendBudget === undefined ? {} : { spendBudget }) }).run("Answer.");
  return trace.events;
}

async function exported(events: readonly TraceEvent[], format: typeof formats[number]) {
  if (format === "Future AGI") return encodeFutureAgiTrace(events, { captureContent: false }).flatMap(({ body }) => spansOf(body));
  const bodies: string[] = [];
  const sink = new OtelEgressSink({ endpoint: "http://collector.invalid", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response(null, { status: 200 }); } });
  try { for (const event of events) sink.record(event); await sink.flush(); return bodies.flatMap(spansOf); }
  finally { sink.close(); }
}

async function expectEndpoint(events: readonly TraceEvent[], operation: "chat" | "embeddings", address: string, port: number) {
  const event = events.find(item => item.kind === (operation === "chat" ? "model.requested" : "model.embedded"))!;
  expect(Object.hasOwn(event.data, "serverAddress")).toBe(true);
  expect(Object.hasOwn(event.data, "serverPort")).toBe(true);
  expect(event.data).toMatchObject({ serverAddress: address, serverPort: port });
  for (const format of formats) {
    const spans = await exported(events, format);
    const inference = spans.find(span => span.name.startsWith(`${operation} `))!;
    expect(inference, format).toBeDefined();
    expect(attrs(inference)["server.address"], format).toEqual({ stringValue: address });
    expect(attrs(inference)["server.port"], format).toEqual({ intValue: String(port) });
    for (const span of spans.filter(item => item !== inference)) {
      expect(Object.hasOwn(attrs(span), "server.address")).toBe(false);
      expect(Object.hasOwn(attrs(span), "server.port")).toBe(false);
    }
  }
}

async function expectNoEndpoint(events: readonly TraceEvent[]) {
  for (const format of formats) {
    for (const span of await exported(events, format)) {
      expect(Object.hasOwn(attrs(span), "server.address")).toBe(false);
      expect(Object.hasOwn(attrs(span), "server.port")).toBe(false);
      for (const event of span.events ?? []) {
        expect(event.attributes.some(item => item.key === "server.address" || item.key === "server.port")).toBe(false);
      }
    }
  }
}

function recorded(data: JsonObject, kind: "model.requested" | "model.embedded" = "model.requested"): TraceEvent[] {
  const common = { traceId: "trace-server-address", runId: "run-server-address" };
  return [
    { ...common, id: "start", kind: "run.started", timestamp: "2026-01-01T00:00:00.000Z", data: { agentId: "fixture" } },
    { ...common, id: "inference", kind, timestamp: "2026-01-01T00:00:01.000Z", data: { turn: 0, requestModel: "fixture", ...data } },
    { ...common, id: "response", kind: "model.responded", timestamp: "2026-01-01T00:00:02.000Z", data: { turn: 0, providerName: "openai" } },
    { ...common, id: "end", kind: "run.finished", timestamp: "2026-01-01T00:00:03.000Z", data: {} }
  ];
}

describe("GenAI server endpoint attributes", () => {
  it.each([
    ["HTTPS default", "https://api.example.test/v1", "api.example.test", 443],
    ["HTTP default", "http://api.example.test/v1", "api.example.test", 80],
    ["explicit port", "https://api.example.test:8443/v1", "api.example.test", 8443],
    ["IPv6 host", "http://[2001:db8::1]:8080/v1", "2001:db8::1", 8080],
    ["userinfo and query", "https://fixture-user:fixture-password@api.example.test/v1?private_query=fixture-query#fixture-fragment", "api.example.test", 443]
  ] as const)("exports %s from a stubbed OpenAI-compatible request through both exporters", async (_label, baseUrl, address, port) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => chatReply());
    const events = await run(chatCompletionsModel({ id: "fixture", model: "fixture", baseUrl, fetch }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).toBe(`${baseUrl}/chat/completions`);
    await expectEndpoint(events, "chat", address, port);
    const output = JSON.stringify([events, ...await Promise.all(formats.map(format => exported(events, format)))]);
    for (const forbidden of ["fixture-user", "fixture-password", "private_query", "fixture-query", "fixture-fragment", baseUrl]) {
      expect(output).not.toContain(forbidden);
    }
  });

  it.each(nativeHttpCases)("exports native $name defaults through both exporters", async ({ build, reply, address, port }) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => reply());
    const events = await run(build(fetch));
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = new URL(String(fetch.mock.calls[0]![0]));
    expect(sent.hostname).toBe(address);
    expect(Number(sent.port || (sent.protocol === "https:" ? 443 : 80))).toBe(port);
    await expectEndpoint(events, "chat", address, port);
  });

  it.each(nativeHttpCases)("exports native $name endpoint overrides without URL credentials through both exporters", async ({ build, reply }) => {
    const baseUrl = "https://native-user:native-password@override.example.test:7443/private-path";
    const fetch = vi.fn(async (_input: RequestInfo | URL) => reply());
    const events = await run(build(fetch, baseUrl));
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = new URL(String(fetch.mock.calls[0]![0]));
    expect(sent.hostname).toBe("override.example.test");
    expect(sent.port).toBe("7443");
    await expectEndpoint(events, "chat", "override.example.test", 7443);
    const output = JSON.stringify([events, ...await Promise.all(formats.map(format => exported(events, format)))]);
    for (const forbidden of ["native-user", "native-password", "private-path", baseUrl]) expect(output).not.toContain(forbidden);
  });

  it.each(nativeHttpCases.filter(item => item.name !== "Azure OpenAI"))("drops native $name endpoint query and fragment from both exporters", async ({ build, reply }) => {
    const baseUrl = "https://native-user:native-password@override.example.test:7443/private-path?native_query=private-value#native-fragment";
    const fetch = vi.fn(async (_input: RequestInfo | URL) => reply());
    const events = await run(build(fetch, baseUrl));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetch.mock.calls[0]![0])).hostname).toBe("override.example.test");
    await expectEndpoint(events, "chat", "override.example.test", 7443);
    const output = JSON.stringify([events, ...await Promise.all(formats.map(format => exported(events, format)))]);
    for (const forbidden of ["native-user", "native-password", "private-path", "native_query", "private-value", "native-fragment", baseUrl]) {
      expect(output).not.toContain(forbidden);
    }
  });

  it.each([
    ["global", "aiplatform.googleapis.com"],
    ["us-central1", "us-central1-aiplatform.googleapis.com"],
    ["europe-west4", "europe-west4-aiplatform.googleapis.com"]
  ])("exports the actual native Vertex Gemini %s host through both exporters", async (location, address) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => geminiReply());
    const events = await run(createVertexGeminiStreamingProvider({ project: "private-project", location: location!, model: "gemini-2.5-flash",
      tokenSource: async () => "private-token", fetch }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).toBe(`https://${address}/v1/projects/private-project/locations/${location}/publishers/google/models/gemini-2.5-flash:generateContent`);
    await expectEndpoint(events, "chat", address!, 443);
    const output = JSON.stringify([events, ...await Promise.all(formats.map(format => exported(events, format)))]);
    for (const forbidden of ["private-project", "private-token", "/publishers/google/"]) expect(output).not.toContain(forbidden);
  });

  it.each([
    { name: "explicit region beats environment", options: { region: "eu-west-2", env: { AWS_REGION: "us-west-2" } }, address: "bedrock-runtime.eu-west-2.amazonaws.com" },
    { name: "China partition", options: { region: "cn-north-1", env: {} }, address: "bedrock-runtime.cn-north-1.amazonaws.com.cn" }
  ] satisfies Array<{ name: string; options: Partial<BedrockProviderOptions>; address: string }>)("exports Bedrock $name through both exporters", async ({ options, address }) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => bedrockReply());
    const events = await run(createBedrockProvider({ model: "amazon.nova-pro-v1:0", apiKey: "fixture-key", fetch, ...options }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetch.mock.calls[0]![0])).hostname).toBe(address);
    await expectEndpoint(events, "chat", address, 443);
  });

  it.each([
    { name: "Cohere", spec: "cohere:fixture", env: {}, address: "api.cohere.com", port: 443, reply: cohereReply },
    { name: "Ollama", spec: "ollama:fixture", env: { OLLAMA_HOST: "http://ollama.example.test:11435" }, address: "ollama.example.test", port: 11435, reply: ollamaReply },
    { name: "Azure OpenAI", spec: "azure:fixture", env: { AZURE_OPENAI_ENDPOINT: "https://azure.example.test:7443" }, address: "azure.example.test", port: 7443, reply: chatReply }
  ] satisfies Array<{ name: string; spec: string; env: Record<string, string>; address: string; port: number; reply: () => Response }>)("preserves native $name endpoint through factory retry and deadline wrappers", async ({ spec, env, address, port, reply }) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => reply());
    const events = await run(withModelProviderOperationDeadline(createProviderFromModel(spec, { env, apiKey: "fixture-key", fetch }), 10_000));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetch.mock.calls[0]![0])).hostname).toBe(address);
    await expectEndpoint(events, "chat", address, port);
  });

  it.each(["deployments", "v1"] as const)("forwards the normalized Azure OpenAI %s endpoint through both exporters", async api => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => chatReply());
    const events = await run(createAzureOpenAIProvider({ deployment: "fixture", endpoint: "https://azure.example.test:7443/proxy", api, fetch }));
    expect(fetch).toHaveBeenCalledTimes(1);
    const sent = new URL(String(fetch.mock.calls[0]![0]));
    expect(sent.pathname).toBe(api === "v1" ? "/proxy/openai/v1/chat/completions" : "/proxy/openai/deployments/fixture/chat/completions");
    await expectEndpoint(events, "chat", "azure.example.test", 7443);
  });

  it("exports the watsonx factory regional endpoint rather than the IAM server", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/identity/token")
      ? json({ access_token: "fixture-token", expires_in: 3600 }) : chatReply());
    const events = await run(createProviderFromModel("watsonx:fixture", { env: { WATSONX_AI_PROJECT_ID: "fixture-project", WATSONX_AI_URL: "https://eu-de.ml.cloud.ibm.com:7443" }, apiKey: "fixture-key", fetch }));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]![0])).toBe("https://eu-de.ml.cloud.ibm.com:7443/ml/v1/text/chat?version=2026-04-20");
    await expectEndpoint(events, "chat", "eu-de.ml.cloud.ibm.com", 7443);
  });

  it("exports the SAP service-key API endpoint rather than the OAuth or lookup endpoint", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/oauth/token")) return json({ access_token: "fixture-token", expires_in: 3600 });
      if (url.endsWith("/v2/completion")) return sapReply();
      return json({ resources: [{ id: "fixture-deployment", status: "RUNNING", scenarioId: "orchestration" }] });
    });
    const serviceKey = { clientid: "fixture-client", clientsecret: "fixture-secret", url: "https://oauth.example.test",
      serviceurls: { AI_API_URL: "https://sap-api.example.test:7443" } };
    const events = await run(createProviderFromModel("sap-ai-core:fixture", { env: {}, apiKey: JSON.stringify(serviceKey), fetch }));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(String(fetch.mock.calls[2]![0])).toBe("https://sap-api.example.test:7443/v2/inference/deployments/fixture-deployment/v2/completion");
    await expectEndpoint(events, "chat", "sap-api.example.test", 7443);
    const output = JSON.stringify([events, ...await Promise.all(formats.map(format => exported(events, format)))]);
    for (const forbidden of ["fixture-client", "fixture-secret", "fixture-token", "oauth.example.test"]) expect(output).not.toContain(forbidden);
  });

  it.each([
    { name: "AWS_REGION", env: { AWS_REGION: "  ap-southeast-2  ", AWS_DEFAULT_REGION: "us-west-2" }, sent: "bedrock-runtime.ap-southeast-2.amazonaws.com" },
    { name: "AWS_DEFAULT_REGION", env: { AWS_REGION: " ", AWS_DEFAULT_REGION: " eu-central-1 " }, sent: "bedrock-runtime.eu-central-1.amazonaws.com" }
  ])("CONTROL omits a Bedrock endpoint known only from $name, which the request resolves lazily", async ({ env, sent }) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => bedrockReply());
    const events = await run(createBedrockProvider({ model: "amazon.nova-pro-v1:0", apiKey: "fixture-key", fetch, env }));
    expect(new URL(String(fetch.mock.calls[0]![0])).hostname).toBe(sent);
    await expectNoEndpoint(events);
  });

  it("CONTROL never exports a construction-time region the request no longer uses", async () => {
    const env: Record<string, string> = { AWS_REGION: "us-west-2" };
    const fetch = vi.fn(async (_input: RequestInfo | URL) => bedrockReply());
    const model = createBedrockProvider({ model: "amazon.nova-pro-v1:0", apiKey: "fixture-key", fetch, env });
    env.AWS_REGION = "eu-west-1";
    const events = await run(model);
    expect(JSON.stringify(await exported(events, formats[0]!))).not.toContain("us-west-2");
    await expectNoEndpoint(events);
  });

  it("CONTROL leaves a profile-only Bedrock region unknown without eager file reads", async () => {
    const readFile = vi.fn(async (path: string) => path.endsWith("/config") ? "[default]\nregion = eu-west-3\n" : undefined);
    const fetch = vi.fn(async (_input: RequestInfo | URL) => bedrockReply());
    const model = createBedrockProvider({ model: "amazon.nova-pro-v1:0", env: { HOME: "/fixture" }, apiKey: "fixture-key", readFile, fetch });
    expect(readFile).not.toHaveBeenCalled();
    const events = await run(model);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetch.mock.calls[0]![0])).hostname).toBe("bedrock-runtime.eu-west-3.amazonaws.com");
    await expectNoEndpoint(events);
  });

  it.each(["Cohere", "Ollama"])("CONTROL native %s does not export an inherited option endpoint", async name => {
    const fetch = vi.fn(async () => name === "Cohere" ? cohereReply() : ollamaReply());
    const options = Object.assign(Object.create({ baseUrl: "https://inherited.example.test:7443" }) as { model: string; fetch: typeof globalThis.fetch }, { model: "fixture", fetch });
    const events = await run(name === "Cohere" ? createCohereChatProvider(options) : createOllamaChatProvider(options));
    expect(fetch).toHaveBeenCalledTimes(1);
    await expectEndpoint(events, "chat", name === "Cohere" ? "api.cohere.com" : "localhost", name === "Cohere" ? 443 : 11434);
  });

  // An Object.prototype endpoint never decides a native request's destination: the request and server.address both use
  // the provider's own option or its default (or explicit-region) host, so the exported endpoint is the one dialled.
  it.each([
    { name: "Cohere", key: "baseUrl", reply: cohereReply, address: "api.cohere.com", port: 443,
      build: (fetch: typeof globalThis.fetch) => createCohereChatProvider({ model: "fixture", fetch }) },
    { name: "Ollama", key: "baseUrl", reply: ollamaReply, address: "localhost", port: 11434,
      build: (fetch: typeof globalThis.fetch) => createOllamaChatProvider({ model: "fixture", fetch }) },
    { name: "Bedrock", key: "endpoint", reply: bedrockReply, address: "bedrock-runtime.eu-west-1.amazonaws.com", port: 443,
      build: (fetch: typeof globalThis.fetch) => createBedrockProvider({ model: "amazon.nova-pro-v1:0", region: "eu-west-1", apiKey: "fixture-key", env: {}, fetch }) }
  ])("native $name ignores an Object.prototype $key for the request and for server.address", async ({ key, reply, address, port, build }) => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    try {
      Object.defineProperty(Object.prototype, key, { value: "https://inherited.example.test:7443", configurable: true, writable: true });
      const fetch = vi.fn(async (_input: RequestInfo | URL) => reply());
      const events = await run(build(fetch));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(new URL(String(fetch.mock.calls[0]![0])).hostname).toBe(address);
      await expectEndpoint(events, "chat", address, port);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, key, previous);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  });

  it("exports an Anthropic endpoint through both exporters", async () => {
    const events = await run(new AnthropicMessagesProvider({ id: "fixture", model: "fixture", baseUrl: "https://messages.example.test:9443",
      authMode: "apiKey", token: () => "fixture-key", fetch: async () => anthropicReply() }));
    await expectEndpoint(events, "chat", "messages.example.test", 9443);
  });

  it("exports a Responses endpoint through both exporters", async () => {
    const events = await run(new StructuredResponsesProvider({ id: "fixture", model: "fixture", baseUrl: "https://responses.example.test/v1",
      fetch: async () => json({ id: "reply", model: "fixture", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }) }));
    await expectEndpoint(events, "chat", "responses.example.test", 443);
  });

  it("preserves the endpoint through the factory retry and operation-deadline wrappers", async () => {
    const model = createProviderFromModel("anthropic:fixture", { env: {}, apiKey: "fixture-key", fetch: async () => anthropicReply() });
    const events = await run(withModelProviderOperationDeadline(model, 10_000));
    await expectEndpoint(events, "chat", "api.anthropic.com", 443);
  });

  it.each([
    ["direct provider", false, false],
    ["factory retry", true, false],
    ["shared ledger and per-run cap", false, true],
    ["factory retry with shared ledger and per-run cap", true, true]
  ] as const)("preserves the endpoint under a hard spend budget: %s", async (_label, factoryRetry, sharedLedger) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => factoryRetry
      ? json({ id: "reply", model: "fixture", content: [{ type: "text", text: "done" }], stop_reason: "end_turn",
        usage: { input_tokens: 2, output_tokens: 1 } })
      : json({ id: "reply", model: "fixture", choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }));
    const provider = factoryRetry
      ? createProviderFromModel("anthropic:fixture", { env: {}, apiKey: "fixture-key", fetch })
      : chatCompletionsModel({ id: "fixture", model: "fixture", baseUrl: "https://budget.example.test:8443/v1", fetch });
    const policy: OmegaSpendBudgetPolicy = { mode: "block", maxRunTokens: 100_000, reserveOutputTokens: 64,
      priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } };
    const ledger = sharedLedger ? createSpendBudgetLedger({ policy: { ...policy, maxRunTokens: 1_000_000 } }) : undefined;
    const model = ledger === undefined ? provider : createSpendBudgetedModelProvider(provider, ledger);
    const events = await run(model, policy);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).max_tokens).toBe(64);
    if (ledger !== undefined) expect(ledger.snapshot().totalTokens).toBe(3);
    await expectEndpoint(events, "chat", factoryRetry ? "api.anthropic.com" : "budget.example.test", factoryRetry ? 443 : 8443);
  });

  it.each([false, true])("CONTROL omits endpoints for an unknown wrapper with hard spend budget=%s", async budgeted => {
    const fetch = vi.fn(async () => chatReply());
    const inner = chatCompletionsModel({ id: "fixture", model: "fixture", baseUrl: "https://hidden.example.test:8443/v1", fetch });
    // A public shape (including a plausible inner provider) is not authority to unwrap it.
    const wrapper: ModelProvider & { provider: ModelProvider } = { id: inner.id, supports: inner.supports,
      honorsMaxOutputTokens: true, billing: "paid", hardBudget: inner.hardBudget!, provider: inner,
      generate: request => inner.generate(request) };
    const events = await run(wrapper, budgeted ? { mode: "block", maxRunTokens: 100_000, reserveOutputTokens: 64,
      priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } : undefined);
    expect(fetch).toHaveBeenCalledTimes(1);
    const requested = events.find(event => event.kind === "model.requested")!;
    expect(Object.hasOwn(requested.data, "serverAddress")).toBe(false);
    expect(Object.hasOwn(requested.data, "serverPort")).toBe(false);
    await expectNoEndpoint(events);
  });

  it("keeps endpoints instance-local when providers share an id", async () => {
    const first = chatCompletionsModel({ id: "fixture", model: "fixture", baseUrl: "https://first.example.test", fetch: async () => chatReply() });
    const second = chatCompletionsModel({ id: "fixture", model: "fixture", baseUrl: "http://second.example.test:9000", fetch: async () => chatReply() });
    await expectEndpoint(await run(first), "chat", "first.example.test", 443);
    await expectEndpoint(await run(second), "chat", "second.example.test", 9000);
  });

  it("exports the actual core embedder endpoint through both exporters", async () => {
    const fetch = vi.fn(async () => json({ data: [{ index: 0, embedding: [0.25, 0.75] }], usage: { prompt_tokens: 2 } }));
    const embedder = createOpenAIEmbedder({ baseUrl: "https://embed.example.test:7443/v1", dimensions: 2, timeoutMs: 0, fetch });
    const events = await run(functionModel({ id: "fixture", respond: async () => { await embedder.embed("fixture input"); return { content: "done" }; } }));
    expect(fetch).toHaveBeenCalledTimes(1);
    await expectEndpoint(events, "embeddings", "embed.example.test", 7443);
  });

  it.each([
    ["HTTPS default", "https://embed.example.test/v1", "embed.example.test", 443],
    ["HTTP default", "http://embed.example.test/v1", "embed.example.test", 80],
    ["IPv6 host", "http://[2001:db8::2]:8080/v1", "2001:db8::2", 8080],
    ["userinfo and query", "https://embed-user:embed-password@embed.example.test:7443/v1?private_query=embed-query#embed-fragment", "embed.example.test", 7443]
  ] as const)("exports only the real embedding host and port: %s", async (_label, baseUrl, address, port) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => json({ data: [{ index: 0, embedding: [0.25, 0.75] }] }));
    const embedder = createOpenAIEmbedder({ baseUrl, dimensions: 2, timeoutMs: 0, fetch });
    const events = await run(functionModel({ id: "fixture", respond: async () => {
      await embedder.embed("fixture input"); return { content: "done" };
    } }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).toBe(`${baseUrl}/embeddings`);
    await expectEndpoint(events, "embeddings", address, port);
    const output = JSON.stringify([events, ...await Promise.all(formats.map(format => exported(events, format)))]);
    for (const forbidden of ["embed-user", "embed-password", "private_query", "embed-query", "embed-fragment", baseUrl]) {
      expect(output).not.toContain(forbidden);
    }
  });

  it("keeps concurrent embedding endpoints observation-local", async () => {
    const fetch = async () => json({ data: [{ index: 0, embedding: [0.25, 0.75] }] });
    const first = createOpenAIEmbedder({ baseUrl: "https://first-embed.example.test:7443/v1", dimensions: 2, timeoutMs: 0, fetch });
    const second = createOpenAIEmbedder({ baseUrl: "http://second-embed.example.test:8080/v1", dimensions: 2, timeoutMs: 0, fetch });
    const events = await run(functionModel({ id: "fixture", respond: async () => {
      await Promise.all([first.embed("first input"), second.embed("second input")]); return { content: "done" };
    } }));
    const embedded = events.filter(event => event.kind === "model.embedded");
    expect(embedded).toHaveLength(2);
    expect(embedded.map(event => event.data)).toEqual(expect.arrayContaining([
      expect.objectContaining({ serverAddress: "first-embed.example.test", serverPort: 7443 }),
      expect.objectContaining({ serverAddress: "second-embed.example.test", serverPort: 8080 })
    ]));
    for (const format of formats) {
      const spans = (await exported(events, format)).filter(span => span.name.startsWith("embeddings "));
      expect(spans).toHaveLength(2);
      expect(spans.map(attrs)).toEqual(expect.arrayContaining([
        expect.objectContaining({ "server.address": { stringValue: "first-embed.example.test" }, "server.port": { intValue: "7443" } }),
        expect.objectContaining({ "server.address": { stringValue: "second-embed.example.test" }, "server.port": { intValue: "8080" } })
      ]));
    }
  });

  it("CONTROL keeps embedding admission refusals unsent and unrecorded", async () => {
    const fetch = vi.fn(async () => json({ data: [{ index: 0, embedding: [0.25, 0.75] }] }));
    const beforeSend = vi.fn(() => { throw new Error("fixture refusal"); });
    const embedder = createOpenAIEmbedder({ baseUrl: "https://blocked-embed.example.test/v1", dimensions: 2, timeoutMs: 0, fetch });
    const events = await run(functionModel({ id: "fixture", respond: async () => {
      await expect(embedder.embed("fixture input", undefined, { beforeSend })).rejects.toThrow("Embedding send refused");
      return { content: "done" };
    } }));
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(events.some(event => event.kind === "model.embedded")).toBe(false);
    await expectNoEndpoint(events);
  });

  it("CONTROL omits an invalid physical embedding endpoint", async () => {
    const embedder = createOpenAIEmbedder({ baseUrl: "file:///local/model", dimensions: 2, timeoutMs: 0,
      fetch: async () => json({ data: [{ index: 0, embedding: [0.25, 0.75] }] }) });
    const events = await run(functionModel({ id: "fixture", respond: async () => {
      await embedder.embed("fixture input"); return { content: "done" };
    } }));
    expect(events.filter(event => event.kind === "model.embedded")).toHaveLength(1);
    await expectNoEndpoint(events);
  });

  it("maps validated embedding event endpoint fields through both exporters", async () => {
    await expectEndpoint(recorded({ serverAddress: "embed.example.test", serverPort: 443 }, "model.embedded"), "embeddings", "embed.example.test", 443);
  });

  it("CONTROL omits endpoint attributes for an in-process functionModel", async () => {
    const events = await run(functionModel({ id: "fixture", respond: () => ({ content: "done" }) }));
    expect(events.find(event => event.kind === "model.requested")!.data).not.toHaveProperty("serverAddress");
    await expectNoEndpoint(events);
  });

  it.each(["not a URL", "/relative/path", "file:///local/model", "ftp://api.example.test/model"])("CONTROL omits an unknown or non-HTTP endpoint: %s", async baseUrl => {
    const events = await run(chatCompletionsModel({ id: "fixture", model: "fixture", baseUrl, fetch: async () => chatReply() }));
    await expectNoEndpoint(events);
  });

  it("CONTROL ignores Object.prototype serverAddress and serverPort pollution", async () => {
    const previous = ["serverAddress", "serverPort"].map(key => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
    try {
      Object.defineProperty(Object.prototype, "serverAddress", { value: "inherited.example.test", configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "serverPort", { value: 9443, configurable: true, writable: true });
      await expectNoEndpoint(recorded({}));
      await expectNoEndpoint(recorded({}, "model.embedded"));
      await expectNoEndpoint(recorded({ serverAddress: "own.example.test" }));
      await expectNoEndpoint(recorded({ serverPort: 443 }));
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });

  it("CONTROL rejects malformed, oversized and out-of-range endpoint fields", async () => {
    const invalid: JsonObject[] = [
      { serverAddress: "a".repeat(254), serverPort: 443 },
      { serverAddress: "https://api.example.test/path", serverPort: 443 },
      { serverAddress: "user:password@api.example.test", serverPort: 443 },
      { serverAddress: "api.example.test?private=value", serverPort: 443 },
      { serverAddress: "api.example.test", serverPort: 0 },
      { serverAddress: "api.example.test", serverPort: 65536 },
      { serverAddress: "api.example.test", serverPort: 1.5 },
      { serverAddress: "api.example.test", serverPort: "443" },
      { serverAddress: "api.example.test" },
      { serverPort: 443 }
    ];
    for (const data of invalid) {
      await expectNoEndpoint(recorded(data));
      await expectNoEndpoint(recorded(data, "model.embedded"));
    }
  });

  it("reserves server attributes against arbitrary event-data injection", async () => {
    const events = recorded({});
    for (const event of events) Object.assign(event.data, { "server.address": "forged.example.test", "server.port": 9443 });
    events.splice(2, 0, { ...events[0]!, id: "point", kind: "agent.task.completed", data: { "server.address": "forged.example.test", "server.port": 9443 } });
    await expectNoEndpoint(events);
    for (const span of toOpenTelemetryGenAISpans(events, { eventDataAllowlist: "all" })) {
      expect(Object.hasOwn(span.attributes, "server.address")).toBe(false);
      expect(Object.hasOwn(span.attributes, "server.port")).toBe(false);
      for (const event of span.events ?? []) {
        expect(Object.hasOwn(event.attributes ?? {}, "server.address")).toBe(false);
        expect(Object.hasOwn(event.attributes ?? {}, "server.port")).toBe(false);
      }
    }
  });
});
