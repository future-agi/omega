import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentSpec, type ModelProvider, type ModelRequest } from "./index.js";

// Audit L01-F5: `maxTurns` 0, -1 and NaN used to give `ok`, `""` and 0 model calls, and 1.5,
// "3" or Infinity were taken as they came. A turn limit is now a positive safe integer or the runtime is
// not built; a run with no limit says so with `unboundedTurns: true`.

function countingProvider(): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "counting",
      supports: ["text"],
      async generate(request: ModelRequest) {
        requests.push(request);
        return { content: "The answer is 42." };
      }
    }
  };
}

const answerer: AgentSpec = { id: "answerer", name: "Answerer", instructions: "Answer.", model: "counting" };

describe("OmegaRuntimeOptions.maxTurns is validated (L01-F5)", () => {
  it.each([0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY, "3"])("refuses maxTurns %s when the runtime is built", (value) => {
    const { provider } = countingProvider();
    expect(
      () => new OmegaRuntime({ providers: new ProviderRegistry().register(provider), maxTurns: value as number })
    ).toThrow(RangeError);
  });

  it("names the positive safe integer rule and the unboundedTurns opt-in", () => {
    expect(() => new OmegaRuntime({ maxTurns: 0 })).toThrow(
      /maxTurns must be a positive safe integer, got 0\..*unboundedTurns: true/
    );
  });

  it("runs a valid limit (control)", async () => {
    const { provider, requests } = countingProvider();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), maxTurns: 3 });
    const out = await runtime.run(answerer, { input: "What is 6*7?" });
    expect(out.content).toBe("The answer is 42.");
    expect(requests).toHaveLength(1);
  });

  it("runs with no limit under unboundedTurns: true and no maxTurns (the opt-in)", async () => {
    const { provider, requests } = countingProvider();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), unboundedTurns: true });
    expect(runtime.unboundedTurns).toBe(true);
    const out = await runtime.run(answerer, { input: "What is 6*7?" });
    expect(out.content).toBe("The answer is 42.");
    expect(requests).toHaveLength(1);
  });
});
