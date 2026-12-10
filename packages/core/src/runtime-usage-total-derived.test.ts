import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentSpec, type ModelProvider, type ModelResponse } from "./index.js";

// Anthropic reports input_tokens and output_tokens but no total. The run's usage.totalTokens is what
// tutorials charge to a token budget (`ctx.recordSpend({ tokens: result.usage?.totalTokens ?? 0 })`),
// so a missing total must not read as zero spend.
class NoTotalProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "acme:no-total";
  constructor(private readonly usage: ModelResponse["usage"]) {}
  async generate(): Promise<ModelResponse> {
    return { content: "ok", usage: this.usage };
  }
}

async function runUsage(usage: ModelResponse["usage"]) {
  const provider = new NoTotalProvider(usage);
  const agent: AgentSpec = { id: "a", name: "A", instructions: "Answer.", model: provider.id };
  const out = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider) }).run(agent, { input: "hi" });
  return out.usage;
}

describe("run usage totals when the provider reports none", () => {
  it("derives totalTokens from input and output", async () => {
    expect(await runUsage({ inputTokens: 15, outputTokens: 4 })).toMatchObject({ inputTokens: 15, outputTokens: 4, totalTokens: 19 });
  });
  it("keeps a total the provider did report", async () => {
    expect(await runUsage({ inputTokens: 9, outputTokens: 1, totalTokens: 101 })).toMatchObject({ totalTokens: 101 });
  });
  it("adds reasoning tokens to a derived total", async () => {
    expect(await runUsage({ inputTokens: 10, outputTokens: 2, reasoningTokens: 5 })).toMatchObject({ totalTokens: 17 });
  });
});
