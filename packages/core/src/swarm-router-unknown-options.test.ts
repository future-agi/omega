import { describe, expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { createSwarmRouter, type SwarmRouterOptions } from "./swarm-router.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const spec = (id: string): AgentSpec => ({
  id,
  name: id,
  model: "router-script",
  instructions: `Answer as ${id}.`,
  tools: []
});

function fixture() {
  const provider: ModelProvider = {
    id: "router-script",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return { content: `${request.agent.id} answered` };
    }
  };
  return createOmega({
    providers: [provider],
    agents: ["a", "b", "agg", "director"].map(spec)
  });
}

describe("createSwarmRouter unknown option validation", () => {
  it.each([
    ["maxConcurency", { maxConcurency: 2 }],
    ["aggregater", { aggregater: "agg" }],
    ["fallbacks", { fallbacks: ["sequential"] }]
  ] as const)("rejects unknown option %s with a TypeError naming the key", (key, extra) => {
    const app = fixture();
    const options = {
      app,
      type: "mixture",
      agents: ["a", "b"],
      aggregator: "agg",
      ...extra
    } as unknown as SwarmRouterOptions;
    expect(() => createSwarmRouter(options)).toThrow(TypeError);
    expect(() => createSwarmRouter(options)).toThrow(
      `Swarm router option ${key} is not supported. Supported options: app, type, fallback, onFallback, agents, flow, aggregator, layers, maxConcurrency, minAnswers, timeoutMs, director, maxLoops, maxMessages.`
    );
  });

  it("accepts all supported options configured for a mixture router", () => {
    const app = fixture();
    const options: SwarmRouterOptions = {
      app,
      type: "mixture",
      fallback: ["sequential"],
      onFallback: vi.fn(),
      agents: ["a", "b"],
      flow: "a -> b",
      aggregator: "agg",
      layers: 2,
      maxConcurrency: 2,
      minAnswers: 1,
      timeoutMs: 5_000,
      director: "director",
      maxLoops: 2,
      maxMessages: 4
    };
    expect(Object.keys(options)).toHaveLength(14);
    expect(() => createSwarmRouter(options)).not.toThrow();
  });

  it("ignores symbol keys on the options object", () => {
    const app = fixture();
    const extra = Symbol("extra");
    const options = {
      app,
      type: "mixture" as const,
      agents: ["a", "b"],
      aggregator: "agg",
      [extra]: "ignored"
    };
    expect(() => createSwarmRouter(options)).not.toThrow();
  });
});
