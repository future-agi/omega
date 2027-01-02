import { describe, expect, it } from "vitest";
import {
  createRetryingModelProvider,
  createVertexGeminiStreamingProvider,
  withModelProviderOperationDeadline,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";
import { createDynamicChatModelProvider } from "./provider-ref.js";
import {
  createChatReasoningEffortProvider,
  resolveChatNativeReasoningEffort
} from "./reasoning-effort-provider.js";

class CapturingProvider implements ModelProvider {
  readonly supports = ["text", "image"] as const;
  readonly toolResultMedia = ["image"] as const;
  readonly requests: ModelRequest[] = [];

  constructor(readonly id: string) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: "ok" };
  }
}

const baseRequest: ModelRequest = {
  agent: { id: "agent", name: "Agent", instructions: "", model: "gpt-5.5" },
  messages: [{ role: "user", content: "solve" }],
  tools: [],
  modalities: ["text"]
};

describe("chat reasoning effort provider", () => {
  it("honors Gemini 3.x chat effort in the native request instead of silently using provider HIGH", async () => {
    const bodies: Array<{ generationConfig?: { thinkingConfig?: unknown } }> = [];
    const native = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "fixture-token",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] });
      },
    });
    let effort = "balanced";
    const provider = createChatReasoningEffortProvider(native, { getEffort: () => effort, getModel: () => "gemini-3.5-flash" });
    await provider.generate(baseRequest);
    effort = "low";
    await provider.generate(baseRequest);
    effort = "xhigh";
    await provider.generate(baseRequest);
    await provider.generate({ ...baseRequest, reasoningEffort: "medium" });
    await provider.generate({ ...baseRequest, reasoningEffort: "" });
    await native.generate(baseRequest);
    expect(bodies.map((body) => body.generationConfig?.thinkingConfig)).toEqual([
      { thinkingLevel: "MEDIUM" }, { thinkingLevel: "LOW" }, { thinkingLevel: "HIGH" }, { thinkingLevel: "MEDIUM" },
      { thinkingBudget: 0 }, { thinkingLevel: "HIGH" },
    ]);
    expect(resolveChatNativeReasoningEffort({ effort: "medium", model: "gemini-3.1-pro-preview" })).toBe("medium");
    expect(resolveChatNativeReasoningEffort({ effort: "high", model: "gemini-30-flash" })).toBeUndefined();
    expect(resolveChatNativeReasoningEffort({ effort: "high", model: "gemini-4.0-pro" })).toBeUndefined();
  });

  it("injects native effort for supported model families", async () => {
    const inner = new CapturingProvider("gpt-5.5");
    const provider = createChatReasoningEffortProvider(inner, {
      getEffort: () => "xhigh",
      getModel: () => "gpt-5.5",
    });

    await provider.generate(baseRequest);

    expect(provider.toolResultMedia).toBe(inner.toolResultMedia);
    expect(inner.requests[0]?.reasoningEffort).toBe("xhigh");
  });

  it("clamps xhigh to high for standard reasoning families", () => {
    expect(resolveChatNativeReasoningEffort({ effort: "xhigh", model: "o3-mini" })).toBe("high");
    expect(resolveChatNativeReasoningEffort({ effort: "xhigh", model: "gemini-2.5-pro" })).toBe("high");
  });

  it("does not add fake effort to unsupported providers or override explicit request effort", async () => {
    const unsupported = new CapturingProvider("echo");
    const wrappedUnsupported = createChatReasoningEffortProvider(unsupported, {
      getEffort: () => "high",
      getModel: () => "echo",
    });

    await wrappedUnsupported.generate(baseRequest);
    expect(unsupported.requests[0]?.reasoningEffort).toBeUndefined();

    const supported = new CapturingProvider("gpt-5.5");
    const wrappedSupported = createChatReasoningEffortProvider(supported, {
      getEffort: () => "xhigh",
      getModel: () => "gpt-5.5",
    });
    await wrappedSupported.generate({ ...baseRequest, reasoningEffort: "medium" });

    expect(supported.requests[0]?.reasoningEffort).toBe("medium");
  });

  it("preserves an explicit empty first-pass effort so a protocol tool boundary can disable thinking", async () => {
    const inner = new CapturingProvider("claude-test");
    const provider = createChatReasoningEffortProvider(inner, {
      getEffort: () => "high",
      getModel: () => "claude-test",
    });

    await provider.generate({ ...baseRequest, reasoningEffort: "", toolChoice: "required" });
    await provider.generate(baseRequest);

    expect(inner.requests.map((request) => request.reasoningEffort)).toEqual(["", "high"]);
    expect(inner.requests[0]?.toolChoice).toBe("required");
  });

  it("lets a strict release route replace a caller-provided effort", async () => {
    const inner = new CapturingProvider("gpt-5.6-terra");
    const provider = createChatReasoningEffortProvider(inner, {
      getEffort: () => "xhigh",
      getModel: () => "gpt-5.6-terra",
      overrideExplicitRequestEffort: true,
    });

    await provider.generate({ ...baseRequest, reasoningEffort: "low" });

    expect(inner.requests[0]?.reasoningEffort).toBe("xhigh");
  });

  it("keeps route limits out of context fitting unless automatic folds forward them (CTX-2)", () => {
    const limits = { inputTokens: { value: 2_000, source: "catalog" as const }, outputTokens: { value: 512, source: "catalog" as const } };
    const inner: ModelProvider = { id: "fixture-limited", supports: ["text"], limits, async generate() { return { content: "ok" }; } };
    const options = { getEffort: () => "high", getModel: () => "fixture-limited" };
    // At K the wrapper declared no limits, so the runtime fitted turns without the route window.
    for (const wrapped of [
      createChatReasoningEffortProvider(inner, options),
      createChatReasoningEffortProvider(inner, { ...options, forwardLimits: false })
    ]) {
      expect(Object.hasOwn(wrapped, "limits")).toBe(false);
      expect(createRetryingModelProvider(wrapped).limits).toBeUndefined();
    }
    const folding = createChatReasoningEffortProvider(inner, { ...options, forwardLimits: true });
    expect(folding.limits).toBe(limits);
    expect(createRetryingModelProvider(folding).limits).toBe(limits);
  });

  it("forwards a provider's capabilities getter only when a consumer reads it", () => {
    const capabilities = { reasoningEffort: { value: "yes", source: "builtin" } } as NonNullable<ModelProvider["capabilities"]>;
    let reads = 0;
    class Provider extends CapturingProvider {
      get capabilities() {
        reads++;
        expect(this).toBe(inner);
        return capabilities;
      }
    }
    const inner = new Provider("gpt-5.5");
    const options = { getEffort: () => "high", getModel: () => inner.id };
    const wrapped = createChatReasoningEffortProvider(inner, options);
    const strict = createChatReasoningEffortProvider(inner, { ...options, overrideExplicitRequestEffort: true });
    expect(strict.capabilities).toBeUndefined();
    expect(reads).toBe(0);
    expect(wrapped.capabilities).toBe(capabilities);
    expect(reads).toBe(1);
  });

  it("keeps capabilities live through dynamic + reasoning + retry + deadline wrapper composition", async () => {
    const capable = new CapturingProvider("gpt-5.5");
    const downgradedRequests: ModelRequest[] = [];
    const downgraded: ModelProvider = {
      id: "gpt-5.5-text-only",
      supports: ["text"],
      async generate(request) {
        downgradedRequests.push(request);
        return { content: "safe" };
      }
    };
    let current: ModelProvider = capable;
    const dynamic = createDynamicChatModelProvider(() => current);
    const reasoning = createChatReasoningEffortProvider(dynamic, {
      getEffort: () => "high",
      getModel: () => "gpt-5.5"
    });
    const wrapped = withModelProviderOperationDeadline(createRetryingModelProvider(reasoning), 1_000);

    expect(wrapped.supports).toEqual(["text", "image"]);
    expect(wrapped.toolResultMedia).toEqual(["image"]);
    current = downgraded;
    expect(wrapped.supports).toEqual(["text"]);
    expect(wrapped.toolResultMedia).toBeUndefined();
    await wrapped.generate(baseRequest);
    expect(downgradedRequests).toHaveLength(1);
  });

  it("sends no adaptive effort to Claude models that reject adaptive thinking (red-team F4)", async () => {
    for (const model of ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929", "claude-haiku-4-5", "claude-opus-4-1", "claude-opus-4-20250514", "claude-3-7-sonnet-latest"]) {
      const inner = new CapturingProvider(model);
      const provider = createChatReasoningEffortProvider(inner, { getEffort: () => "high", getModel: () => model });
      await provider.generate(baseRequest);
      expect(inner.requests[0]?.reasoningEffort, model).toBeUndefined();
    }
    for (const model of ["claude-sonnet-4-6", "claude-opus-4-8", "claude-opus-5-0"]) {
      const inner = new CapturingProvider(model);
      const provider = createChatReasoningEffortProvider(inner, { getEffort: () => "high", getModel: () => model });
      await provider.generate(baseRequest);
      expect(inner.requests[0]?.reasoningEffort, model).toBe("high");
    }
  });
});

it("fits explicit internal requests too, and suppresses a launch override when the proxy disables reasoning", async () => {
  const inner = new CapturingProvider("custom");
  let enabled = true;
  const wrapper = createChatReasoningEffortProvider(inner, {
    getModel: () => "custom",
    getEffort: () => "max",
    getExplicitWireEffort: () => "max",
    getRoute: () => ({
      customProvider: true,
      overlay: { provider: "proxy", id: "custom", capabilities: {reasoning: enabled ? ["minimal", "low"] : false} },
    }),
  });
  await wrapper.generate({...baseRequest, reasoningEffort:"xhigh"});
  enabled = false;
  await wrapper.generate(baseRequest);
  expect(inner.requests.map(item => item.reasoningEffort)).toEqual(["low", ""]);
});

it("forwards explicit launch and request effort for discovered proxy models lacking reasoning metadata, while still suppressing reasoningField none", async () => {
  const discoveredInner = new CapturingProvider("discovered-model");
  const discoveredWrapper = createChatReasoningEffortProvider(discoveredInner, {
    getModel: () => "discovered-model",
    getEffort: () => "high",
    getEffortChosen: () => true,
    getExplicitWireEffort: () => "high",
    getRoute: () => ({
      customBaseUrl: true,
      overlay: { provider: "openai", id: "discovered-model" },
    }),
  });
  await discoveredWrapper.generate(baseRequest);
  await discoveredWrapper.generate({ ...baseRequest, reasoningEffort: "xhigh" });
  expect(discoveredInner.requests.map((item) => item.reasoningEffort)).toEqual(["high", "xhigh"]);

  const noneFieldInner = new CapturingProvider("no-field-model");
  const noneFieldWrapper = createChatReasoningEffortProvider(noneFieldInner, {
    getModel: () => "no-field-model",
    getEffort: () => "high",
    getEffortChosen: () => true,
    getExplicitWireEffort: () => "high",
    getRoute: () => ({
      customProvider: true,
      overlay: { provider: "proxy", id: "no-field-model", capabilities: { reasoningField: "none" } },
    }),
  });
  await noneFieldWrapper.generate(baseRequest);
  expect(noneFieldInner.requests[0]?.reasoningEffort).toBe("");
});
