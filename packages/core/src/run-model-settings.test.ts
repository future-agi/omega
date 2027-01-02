import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  createOmega,
  defineTool,
  remoteA2aAgent,
  type AgentSpec,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type OmegaAppRunOptions,
  type OmegaRuntimeRunOptions
} from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

// Intersections let the file collect before the public `modelSettings` field exists.
type Settings = {
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxOutputTokens?: number;
  readonly reasoningEffort?: string;
};
type WithSettings = { readonly modelSettings?: Settings | unknown };
type RunOptions = OmegaRuntimeRunOptions & OmegaAppRunOptions & WithSettings;

const lookupSchema = { name: "lookup", description: "Look up a record.", inputSchema: { type: "object" } };
const settings: Settings = { temperature: 0.2, topP: 0.9, reasoningEffort: "high", maxOutputTokens: 1000 };

/** A provider that records every request: a tool call first, then a final answer. */
function recordingProvider(): { provider: ModelProvider; seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "settings-model", supports: ["text"],
    async generate(input) {
      seen.push(input);
      return seen.length === 1
        ? { content: "Looking up.", toolCalls: [{ id: "lookup-1", name: "lookup", arguments: {} }] }
        : { content: "Found the record." };
    }
  };
  return { provider, seen };
}

const lookup = defineTool({ ...lookupSchema, execute: () => ({ found: true }) });

function spec(extra: Partial<AgentSpec> = {}): AgentSpec {
  return {
    id: "settings", name: "Settings", instructions: "Look up a record.", model: "settings-model",
    tools: ["lookup"], sandbox: { mode: "none" }, ...extra
  } as AgentSpec;
}

async function runDirect(run: RunOptions, extra: Partial<AgentSpec> = {}): Promise<ModelRequest[]> {
  const { provider, seen } = recordingProvider();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup), streaming: "off"
  });
  await runtime.run(spec(extra), { input: "Find the record." }, run);
  return seen;
}

describe("run model settings", () => {
  it("forwards reasoning grace and one-shot policy without exposing the host callback", async () => {
    const seen = await runDirect({ modelSettings: {
      thinkingGraceMs: 300_000, promptCacheMode: "system-only", onPromptCacheKeepAlive: () => {}
    } });
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request).toMatchObject({ thinkingGraceMs: 300_000, promptCacheMode: "system-only" });
      expect(request).not.toHaveProperty("onPromptCacheKeepAlive");
    }
  });

  it("sends every setting on every model request of the run", async () => {
    // Fails before the feature: the run option is ignored, so no request carries topP or maxOutputTokens.
    const seen = await runDirect({ modelSettings: settings });
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request.temperature).toBe(0.2);
      expect(request.topP).toBe(0.9);
      expect(request.reasoningEffort).toBe("high");
      expect(request.maxOutputTokens).toBe(1000);
    }
  });

  it("wins over the agent's own temperature", async () => {
    // Fails before the feature: the agent's 0.7 is sent on both requests.
    const seen = await runDirect({ modelSettings: { temperature: 0 } }, { temperature: 0.7 });
    expect(seen.map((request) => request.temperature)).toEqual([0, 0]);
  });

  it("keeps the agent's temperature when the run sets none", async () => {
    // Fails before the feature: no request carries topP.
    const seen = await runDirect({ modelSettings: { topP: 0.5 } }, { temperature: 0.7 });
    expect(seen.map((request) => request.temperature)).toEqual([0.7, 0.7]);
    expect(seen.map((request) => request.topP)).toEqual([0.5, 0.5]);
  });

  it("lets initialReasoningEffort replace the run effort on the first request only", async () => {
    // Fails before the feature: the second request carries no effort at all.
    const seen = await runDirect({ initialReasoningEffort: "low", modelSettings: { reasoningEffort: "high" } });
    expect(seen.map((request) => request.reasoningEffort)).toEqual(["low", "high"]);
  });

  it("keeps the empty first-turn effort over the run effort", async () => {
    // Fails before the feature: the second request carries no effort at all.
    const seen = await runDirect({ initialReasoningEffort: "", modelSettings: { reasoningEffort: "medium" } });
    expect(seen.map((request) => request.reasoningEffort)).toEqual(["", "medium"]);
  });

  const invalid: readonly [string, string, unknown][] = [
    ["modelSettings.thinkingGraceMs", "negative time", { thinkingGraceMs: -5 }],
    ["modelSettings.promptCacheMode", "unknown mode", { promptCacheMode: "all" }],
    ["modelSettings.promptCacheTtl", "invalid lifetime", { promptCacheTtl: "1d" }],
    ["modelSettings.onPromptCacheKeepAlive", "not callable", { onPromptCacheKeepAlive: true }],
    ["modelSettings", "a string", "fast"],
    ["modelSettings", "an array", [0.2]],
    ["modelSettings.temperature", "below 0", { temperature: -0.1 }],
    ["modelSettings.temperature", "above 2", { temperature: 2.5 }],
    ["modelSettings.temperature", "NaN", { temperature: Number.NaN }],
    ["modelSettings.temperature", "a string", { temperature: "0.2" }],
    ["modelSettings.topP", "0", { topP: 0 }],
    ["modelSettings.topP", "above 1", { topP: 1.5 }],
    ["modelSettings.topP", "Infinity", { topP: Number.POSITIVE_INFINITY }],
    ["modelSettings.maxOutputTokens", "0", { maxOutputTokens: 0 }],
    ["modelSettings.maxOutputTokens", "a fraction", { maxOutputTokens: 10.5 }],
    ["modelSettings.maxOutputTokens", "an unsafe integer", { maxOutputTokens: Number.MAX_SAFE_INTEGER + 1 }],
    ["modelSettings.reasoningEffort", "a number", { reasoningEffort: 3 }],
    ["modelSettings.reasoningEffort", "empty", { reasoningEffort: "" }]
  ];
  for (const [field, label, value] of invalid) {
    it(`refuses ${field} given ${label} before any model request`, async () => {
      // Fails before the feature: the run ignores the option and sends two requests.
      const { provider, seen } = recordingProvider();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup), streaming: "off"
      });
      const outcome = await runtime.run(spec(), { input: "Find the record." }, { modelSettings: value } as RunOptions)
        .then(() => undefined, (error: unknown) => error);
      expect(outcome).toBeInstanceOf(TypeError);
      expect((outcome as TypeError).message).toContain(field);
      expect(seen).toHaveLength(0);
    });
  }

  it("forwards modelSettings through app.run", async () => {
    // Fails before the feature: the app does not forward the option, so no request carries it.
    const { provider, seen } = recordingProvider();
    const app = createOmega({
      providers: [provider], autoTracing: false, streaming: "off",
      agents: [agent({ id: "settings", name: "Settings", instructions: "Look up a record.", model: provider.id,
        memory: false, tools: [lookup], sandbox: { mode: "none" } })]
    });
    await app.run("Find the record.", { modelSettings: settings } as RunOptions);
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request).toMatchObject({ temperature: 0.2, topP: 0.9, reasoningEffort: "high", maxOutputTokens: 1000 });
    }
  });

  it("still sends an empty effort on the retry after a blank answer", async () => {
    // Fails before the feature: the first request carries no effort.
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "settings-model", supports: ["text"],
      async generate(input) {
        seen.push(input);
        return seen.length === 1 ? { content: "" } : { content: "Every system is green." };
      }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming: "off" });
    const output = await runtime.run(spec({ tools: [] }), { input: "Name one launch check." },
      { modelSettings: { reasoningEffort: "high" } } as RunOptions);
    expect(seen.map((request) => request.reasoningEffort)).toEqual(["high", ""]);
    expect(seen[1]!.toolChoice).toBe("none");
    expect(output.content).toBe("Every system is green.");
  });

  it("sends the run's cap under a warn budget, which never caps a request", async () => {
    // Fails before the feature: no request carries maxOutputTokens. A warn budget only advises, so its
    // plan has no per-call cap to take the lower of.
    const { provider, seen } = recordingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(lookup), streaming: "off",
      spendBudget: { mode: "warn", maxRunTokens: 1_000_000, reserveOutputTokens: 64 }
    });
    await runtime.run(spec(), { input: "Find the record." }, { modelSettings: { maxOutputTokens: 1000 } } as RunOptions);
    expect(seen.map((request) => request.maxOutputTokens)).toEqual([1000, 1000]);
  });

  for (const [runCap, sent] of [[8000, 64], [32, 32]] as const) {
    it(`sends ${sent} under a hard budget reserving 64 when the run asks for ${runCap}`, async () => {
      // 8000: passes before the feature (the reserve is sent) and guards that the run never raises it.
      // 32: fails before the feature, which sends the reserve of 64.
      const host = scriptedModel({
        id: "settings-model", billing: "free", honorsMaxOutputTokens: true,
        hardBudget: { estimateInputTokens: () => 10 },
        turns: [{ content: "Done.", usage: { inputTokens: 10, outputTokens: 1 } }]
      });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(host), streaming: "off",
        spendBudget: { mode: "block", maxRunTokens: 100_000, reserveOutputTokens: 64 }
      });
      await runtime.run(spec({ tools: [] }), { input: "Answer." }, { modelSettings: { maxOutputTokens: runCap } } as RunOptions);
      expect(host.requests).toHaveLength(1);
      expect(host.requests[0]!.maxOutputTokens).toBe(sent);
    });
  }

  it("refuses invalid settings for a remote agent before the peer is called", async () => {
    // Fails before the feature: the remote peer is called and the run answers.
    let calls = 0;
    const client = {
      async requestV1(): Promise<JsonValue> {
        calls += 1;
        return { task: { id: "task-1", contextId: "ctx-1", status: { state: "TASK_STATE_COMPLETED" },
          artifacts: [{ artifactId: "art-1", parts: [{ text: "remote answer" }] }] } };
      }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });
    const outcome = await runtime.run(remoteA2aAgent({ id: "remote", name: "Remote", client }), { input: "Hello." },
      { modelSettings: { temperature: 5 } } as RunOptions).then(() => undefined, (error: unknown) => error);
    expect(outcome).toBeInstanceOf(TypeError);
    expect((outcome as TypeError).message).toContain("modelSettings.temperature");
    expect(calls).toBe(0);
  });

  it("sends today's request when the run has no model settings", async () => {
    // A control: passes before and after the feature.
    const seen = await runDirect({}, { temperature: 0.7 });
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request.temperature).toBe(0.7);
      expect(request).not.toHaveProperty("topP");
      expect(request).not.toHaveProperty("reasoningEffort");
      expect(request).not.toHaveProperty("maxOutputTokens");
    }
  });
});
