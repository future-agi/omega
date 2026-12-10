import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentSpec, type ModelProvider, type ModelResponse } from "./index.js";

class ScriptedUsageProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "acme:reasoning-usage";

  constructor(private readonly usage: ModelResponse["usage"]) {}

  async generate(): Promise<ModelResponse> {
    return { content: "ok", ...(this.usage === undefined ? {} : { usage: this.usage }) };
  }
}

async function runUsage(usage?: ModelResponse["usage"]) {
  const provider = new ScriptedUsageProvider(usage);
  const agent: AgentSpec = { id: "usage", name: "Usage", instructions: "Answer.", model: provider.id };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  const result = await runtime.run(agent, { input: "hi" });
  return result.usage;
}

describe("run usage includes every reported token part", () => {
  it("R01 derives a total from reasoning-only usage", async () => {
    expect(await runUsage({ reasoningTokens: 120 })).toEqual({ reasoningTokens: 120, totalTokens: 120 });
  });

  it("R02 distinguishes zero reasoning tokens from absent usage", async () => {
    expect(await runUsage({ reasoningTokens: 0 })).toEqual({ reasoningTokens: 0, totalTokens: 0 });
  });

  it("C01 sums input and reasoning without output", async () => {
    expect(await runUsage({ inputTokens: 10, reasoningTokens: 5 })).toEqual({
      inputTokens: 10, reasoningTokens: 5, totalTokens: 15
    });
  });

  it("C02 sums output and reasoning without input", async () => {
    expect(await runUsage({ outputTokens: 4, reasoningTokens: 5 })).toEqual({
      outputTokens: 4, reasoningTokens: 5, totalTokens: 9
    });
  });

  it("C03 sums input output and reasoning", async () => {
    expect(await runUsage({ inputTokens: 10, outputTokens: 2, reasoningTokens: 5 })).toEqual({
      inputTokens: 10, outputTokens: 2, reasoningTokens: 5, totalTokens: 17
    });
  });

  it("C04 preserves a vendor total instead of recomputing it", async () => {
    expect(await runUsage({ reasoningTokens: 120, totalTokens: 999 })).toEqual({
      reasoningTokens: 120, totalTokens: 999
    });
  });

  it("C05 preserves an explicit vendor total of zero", async () => {
    expect(await runUsage({ reasoningTokens: 120, totalTokens: 0 })).toEqual({
      reasoningTokens: 120, totalTokens: 0
    });
  });

  it("C06 leaves absent usage absent", async () => {
    expect(await runUsage()).toBeUndefined();
  });

  it("C07 does not fabricate a total for an empty usage object", async () => {
    expect(await runUsage({})).toBeUndefined();
  });

  it("C08 preserves cost-only usage without fabricating token usage", async () => {
    expect(await runUsage({ costUsd: 0.01 })).toEqual({ costUsd: 0.01 });
  });

  it("C09 still sums input and output without reasoning", async () => {
    expect(await runUsage({ inputTokens: 15, outputTokens: 4 })).toEqual({
      inputTokens: 15, outputTokens: 4, totalTokens: 19
    });
  });
});
