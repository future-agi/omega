import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createMetacognitionFromProvider,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  createRunCappedModelProvider,
  createVertexGeminiStreamingProvider,
  gatewayModel,
  modelCapabilitySetFrom,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type OmegaSpendBudgetPolicy,
} from "./index.js";

const ASSESSMENT = { confidence: 0.9, rationale: "Checked the current evidence." };
const REPLY = JSON.stringify(ASSESSMENT);
const CONTEXT = { admitted: ["range test passes"], lastAction: "check range" };
const JUDGE: AgentSpec = {
  id: "core-metacognition", name: "Core monitor", instructions: "Assess confidence.", model: "fixture",
};
const ADAPTERS = ["chat-completions", "responses", "anthropic", "vertex", "gateway"] as const;
type Adapter = typeof ADAPTERS[number];

function adapter(kind: Adapter, configuredCap?: number) {
  const bodies: Record<string, unknown>[] = [];
  const requests: ModelRequest[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (kind === "responses") return Response.json({
      id: "response-fixture", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: REPLY }] }],
    });
    if (kind === "anthropic") return Response.json({
      id: "message-fixture", type: "message", role: "assistant",
      content: [{ type: "text", text: REPLY }], stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    if (kind === "vertex") return Response.json({ candidates: [{
      content: { role: "model", parts: [{ text: REPLY }] }, finishReason: "STOP",
    }] });
    return Response.json({ choices: [{ message: { role: "assistant", content: REPLY }, finish_reason: "stop" }] });
  };
  const options = {
    id: "fixture-route", model: "fixture-model", baseUrl: "https://fixture.invalid/v1",
    apiKey: "fixture", fetch: fetchImpl,
  };
  const physical = kind === "chat-completions" ? new ChatCompletionsCompatibleProvider(options)
    : kind === "responses" ? new StructuredResponsesProvider({
      ...options, ...(configuredCap !== undefined ? { maxOutputTokens: configuredCap } : {}),
    })
    : kind === "anthropic" ? new AnthropicMessagesProvider({
      ...options, authMode: "apiKey", token: () => "fixture", maxTokens: configuredCap ?? 32000,
    })
    : kind === "gateway" ? gatewayModel({ ...options, env: {} })
    : createVertexGeminiStreamingProvider({
      project: "fixture", location: "global", model: "gemini-3.5-flash",
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      tokenSource: async () => "fixture-token", fetch: fetchImpl,
    });
  const provider = Object.create(physical, {
    generate: { value: (request: ModelRequest) => {
      requests.push(request);
      return physical.generate(request);
    } },
  }) as ModelProvider;
  const limit = (body: Record<string, unknown>): unknown => kind === "vertex"
    ? (body["generationConfig"] as Record<string, unknown> | undefined)?.["maxOutputTokens"]
    : body[kind === "responses" ? "max_output_tokens" : "max_tokens"];
  return { provider, bodies, requests, limit };
}

async function assess(provider: ModelProvider) {
  const port = createMetacognitionFromProvider(provider, { ...JUDGE, model: provider.id });
  expect(await port.assessConfidence("Fix the range bound", CONTEXT)).toEqual(ASSESSMENT);
}

function recorder(support: boolean | undefined = true, effort: "yes" | "no" | "unknown" = "yes") {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "core-review-recorder", supports: ["text"], billing: "free",
    ...(support !== undefined ? { honorsMaxOutputTokens: support } : {}),
    capabilities: modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint"),
    hardBudget: { estimateInputTokens: () => 10 },
    async generate(request) {
      requests.push(request);
      return { content: REPLY, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    },
  };
  return { provider, requests };
}

// Check the ModelRequest first: even Anthropic's larger native default must fail RED as "limit absent".
describe("C25 core metacognition request and wire allowance", () => {
  for (const kind of ADAPTERS) {
    for (const effort of ["yes", "unknown"] as const) {
      it(`${kind} carries ${effort === "yes" ? 4096 : 16384} on the request and wire`, async () => {
        const { provider, requests, bodies, limit } = adapter(kind);
        Object.defineProperty(provider, "capabilities", {
          value: modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint"),
        });
        await assess(provider);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.maxOutputTokens).toBe(effort === "yes" ? 4096 : 16384);
        expect(bodies).toHaveLength(1);
        expect(limit(bodies[0]!)).toBe(effort === "yes" ? 4096 : 16384);
      });
    }
  }
  for (const effort of ["no", "missing"] as const) {
    it(`uses 16384 when reasoning-effort support is ${effort}`, async () => {
      const { provider, requests } = recorder();
      Object.defineProperty(provider, "capabilities", {
        value: effort === "missing" ? undefined : modelCapabilitySetFrom({ reasoningEffort: "no" }, "endpoint"),
      });
      await assess(provider);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.maxOutputTokens).toBe(16384);
    });
  }
  it("reads route declarations on every assessment, including a switch to non-enforcement", async () => {
    const { provider, requests } = recorder();
    let support = true;
    let effort: "yes" | "unknown" = "yes";
    Object.defineProperties(provider, {
      honorsMaxOutputTokens: { get: () => support },
      capabilities: { get: () => modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint") },
    });
    const port = createMetacognitionFromProvider(provider, JUDGE);
    await port.assessConfidence("first", CONTEXT);
    effort = "unknown";
    await port.assessConfidence("second", CONTEXT);
    support = false;
    await port.assessConfidence("third", CONTEXT);
    expect(requests).toHaveLength(3);
    expect(requests[0]?.maxOutputTokens).toBe(4096);
    expect(requests[1]?.maxOutputTokens).toBe(16384);
    expect(requests[2]).not.toHaveProperty("maxOutputTokens");
  });
});

describe("C25 core metacognition unchanged controls", () => {
  for (const support of [false, undefined]) {
    it(`omits an output cap on a non-enforcing or undeclared route (${String(support)})`, async () => {
      // Pass undefined explicitly without the recorder's default parameter substituting true.
      const { provider, requests } = recorder(false);
      Object.defineProperty(provider, "honorsMaxOutputTokens", { value: support });
      await assess(provider);
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty("maxOutputTokens");
    });
  }
  for (const kind of ["responses", "anthropic"] as const) {
    it(`${kind} retains a configured tighter 256-token wire cap`, async () => {
      const { provider, bodies, limit } = adapter(kind, 256);
      await assess(provider);
      expect(bodies).toHaveLength(1);
      expect(limit(bodies[0]!)).toBe(256);
    });
  }
  it("retains a caller's tighter output-cap provider wrapper", async () => {
    const { provider: physical, requests } = recorder();
    const provider = Object.create(physical, {
      generate: { value: (request: ModelRequest) => physical.generate({
        ...request, maxOutputTokens: Math.min(request.maxOutputTokens ?? 256, 256),
      }) },
    }) as ModelProvider;
    await assess(provider);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(256);
  });
  const policies: readonly { name: string; policy: OmegaSpendBudgetPolicy; expected: number }[] = [
    { name: "operator per-call allowance", policy: { maxRunTokens: 100000, reserveOutputTokens: 256 }, expected: 256 },
    { name: "undeclared-route default allowance", policy: { maxRunTokens: 100000 }, expected: 1024 },
    { name: "remaining task budget", policy: { maxRunTokens: 266, reserveOutputTokens: 20000 }, expected: 256 },
  ];
  for (const { name, policy, expected } of policies) {
    it(`retains the tighter spend-budget ${name}`, async () => {
      const { provider: physical, requests } = recorder();
      const ledger = createSpendBudgetLedger({ policy });
      await assess(createSpendBudgetedModelProvider(physical, ledger));
      expect(requests).toHaveLength(1);
      expect(requests[0]?.maxOutputTokens).toBe(expected);
      expect(ledger.snapshot().totalTokens).toBe(15);
    });
  }
  it("retains the tighter per-run allowance when the binding names a different shared ledger", async () => {
    const { provider: physical, requests } = recorder();
    const shared = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 20000 } });
    const run = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 256 } });
    await assess(createRunCappedModelProvider(createSpendBudgetedModelProvider(physical, shared), run));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(256);
    expect(shared.snapshot().totalTokens).toBe(15);
    expect(run.snapshot().totalTokens).toBe(15);
  });
  it("ordinary caller-specified caps retain their existing budget precedence", async () => {
    const { provider: physical, requests } = recorder();
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100000, reserveOutputTokens: 256 } });
    const provider = createSpendBudgetedModelProvider(physical, ledger);
    await provider.generate({
      agent: JUDGE, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"],
      maxOutputTokens: 2048,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(2048);
  });
  it("retains a tighter derived spend-budget allowance on an unknown-effort reasoning route", async () => {
    const { provider: physical, requests } = recorder(true, "unknown");
    Object.defineProperty(physical, "capabilities", {
      value: modelCapabilitySetFrom({ reasoning: "yes", reasoningEffort: "unknown" }, "endpoint"),
    });
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100000 } });
    await assess(createSpendBudgetedModelProvider(physical, ledger));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(8192);
  });
  it("ordinary runtime main turns remain uncapped before and after the monitor runs", async () => {
    const { provider, requests } = recorder();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(),
      trace: new InMemoryTraceSink(), maxTurns: 2,
    });
    const main: AgentSpec = {
      id: "ordinary-main", name: "Main", instructions: "Greet the user.",
      model: provider.id, tools: [], sandbox: { mode: "none" },
    };
    await runtime.run(main, { input: "hello", sessionId: "before-monitor" });
    await assess(provider);
    await runtime.run(main, { input: "hello again", sessionId: "after-monitor" });
    const mainRequests = requests.filter((request) => request.agent.id === main.id);
    expect(mainRequests.length).toBeGreaterThanOrEqual(2);
    for (const request of mainRequests) expect(request).not.toHaveProperty("maxOutputTokens");
  });
  for (const kind of ADAPTERS) {
    it(`${kind} ordinary requests keep their native default after the monitor runs`, async () => {
      const { provider, requests, bodies, limit } = adapter(kind);
      await assess(provider);
      const main: ModelRequest = {
        agent: { ...JUDGE, id: "ordinary-main", model: provider.id },
        messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"],
      };
      await provider.generate(main);
      expect(requests).toHaveLength(2);
      expect(requests[1]).not.toHaveProperty("maxOutputTokens");
      expect(bodies).toHaveLength(2);
      expect(limit(bodies[1]!)).toBe(kind === "anthropic" ? 32000 : undefined);
      expect(main).not.toHaveProperty("maxOutputTokens");
    });
  }
});
