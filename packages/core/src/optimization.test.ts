import { describe, expect, it } from "vitest";
import {
  AgentOptimizer,
  createModelRouteOptimizationRecommendation,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  summarizeOptimizationResult,
  traceEvent,
  type AgentSpec,
  type EvalSuite,
  type ModelProvider,
  type ModelResponse,
  type SimulationScenario
} from "./index.js";

class FixedProvider implements ModelProvider {
  readonly supports = ["text"] as const;

  constructor(
    readonly id: string,
    private readonly output: string
  ) {}

  async generate(): Promise<ModelResponse> {
    return { content: this.output };
  }
}

const baselineAgent: AgentSpec = {
  id: "agent_baseline",
  name: "Baseline Agent",
  instructions: "Baseline instructions.",
  model: "baseline-model",
  sandbox: { mode: "none" }
};

const optimizedAgent: AgentSpec = {
  ...baselineAgent,
  id: "agent_optimized",
  instructions: "Optimized instructions.",
  model: "optimized-model"
};

const failingAgent: AgentSpec = {
  ...baselineAgent,
  id: "agent_failing",
  instructions: "Unsafe optimized instructions.",
  model: "failing-model"
};

const suite: EvalSuite = {
  id: "quality-gate",
  judges: [{ kind: "output.contains", params: { text: "ship" } }],
  cases: [{ id: "default", input: "Can this ship?" }]
};

const scenario: SimulationScenario = {
  id: "conversation-gate",
  judges: [{ kind: "trace.excludes", params: { kinds: ["run.failed"] } }],
  turns: [
    {
      id: "turn-1",
      input: "What happens next?",
      judges: [{ kind: "output.contains", params: { text: "ship" } }]
    }
  ]
};

describe("AgentOptimizer", () => {
  it("accepts a candidate only after it passes eval and simulation gates", async () => {
    const trace = new InMemoryTraceSink();
    const result = await new AgentOptimizer({
      trace,
      candidates: [
        { id: "baseline", agent: baselineAgent },
        { id: "optimized", agent: optimizedAgent }
      ],
      evalSuites: [suite],
      simulationScenarios: [scenario],
      constraints: { minImprovement: 0.01 },
      runtimeFactory: (candidate) =>
        new OmegaRuntime({
          providers: new ProviderRegistry()
            .register(new FixedProvider("baseline-model", "not ready"))
            .register(new FixedProvider("optimized-model", "ready to ship"))
            .register(new FixedProvider("failing-model", "broken"))
        })
    }).run();

    const summary = summarizeOptimizationResult(result);

    expect(result.accepted).toBe(true);
    expect(result.selected.candidate.id).toBe("optimized");
    expect(summary.selectedCandidateId).toBe("optimized");
    expect(trace.events.map((event) => event.kind)).toContain("optimization.finished");
  });

  it("rolls back to baseline when a candidate violates required gates", async () => {
    const result = await new AgentOptimizer({
      candidates: [
        { id: "baseline", agent: optimizedAgent },
        { id: "candidate", agent: failingAgent }
      ],
      evalSuites: [suite],
      simulationScenarios: [scenario],
      constraints: { minImprovement: 0.01 },
      runtimeFactory: () =>
        new OmegaRuntime({
          providers: new ProviderRegistry()
            .register(new FixedProvider("optimized-model", "ready to ship"))
            .register(new FixedProvider("failing-model", "broken"))
        })
    }).run();

    expect(result.accepted).toBe(false);
    expect(result.selected.candidate.id).toBe("baseline");
    expect(result.candidates[1]?.violations).toContain("all eval suites and simulations must pass");
  });

  it("turns repeated model-route fallback evidence into a policy recommendation", () => {
    const traceId = "trace_model_route_learning";
    const runId = "run_model_route_learning";
    const events = [
      traceEvent(traceId, runId, "model.requested", {
        model: "adaptive-model",
        providerId: "adaptive-model",
        turn: 0,
        requiredModalities: ["text"]
      }),
      traceEvent(traceId, runId, "model.responded", {
        turn: 0,
        hasToolCalls: false,
        hasHandoff: false,
        modelRouter: {
          routerId: "adaptive-model",
          providerId: "vision-stable",
          policyId: "ordered",
          candidateProviderIds: ["cheap-text", "vision-stable"],
          rankedProviderIds: ["cheap-text", "vision-stable"],
          attempt: 2,
          fallbackFailures: ["cheap-text: unavailable"]
        }
      }),
      traceEvent(traceId, runId, "model.requested", {
        model: "adaptive-model",
        providerId: "adaptive-model",
        turn: 1,
        requiredModalities: ["text"]
      }),
      traceEvent(traceId, runId, "model.responded", {
        turn: 1,
        hasToolCalls: false,
        hasHandoff: false,
        modelRouter: {
          routerId: "adaptive-model",
          providerId: "vision-stable",
          policyId: "ordered",
          candidateProviderIds: ["cheap-text", "vision-stable"],
          rankedProviderIds: ["cheap-text", "vision-stable"],
          attempt: 2,
          fallbackFailures: ["cheap-text: unavailable"]
        }
      }),
      traceEvent(traceId, runId, "model.requested", {
        model: "adaptive-model",
        providerId: "adaptive-model",
        turn: 2,
        requiredModalities: ["text", "image"]
      }),
      traceEvent(traceId, runId, "model.responded", {
        turn: 2,
        hasToolCalls: false,
        hasHandoff: false,
        modelRouter: {
          routerId: "adaptive-model",
          providerId: "vision-stable",
          policyId: "ordered",
          candidateProviderIds: ["vision-stable"],
          rankedProviderIds: ["vision-stable"],
          attempt: 1,
          fallbackFailures: []
        }
      })
    ];

    const recommendation = createModelRouteOptimizationRecommendation(events, {
      routerId: "adaptive-model",
      maxFallbackRate: 0.2
    });

    expect(recommendation.action).toBe("promote-stable-provider");
    expect(recommendation.routerId).toBe("adaptive-model");
    expect(recommendation.fallbackRate).toBeCloseTo(2 / 3);
    expect(recommendation.routePriorities[0]).toMatchObject({
      providerId: "vision-stable",
      priority: 10
    });
    expect(recommendation.recommendedPolicy).toMatchObject({
      id: "learned-adaptive-model-routing-policy",
      priorityWeight: 1
    });
    expect(recommendation.evalGate).toEqual({
      kind: "model.route",
      params: {
        routerId: "adaptive-model",
        policyId: "learned-adaptive-model-routing-policy",
        maxAttempts: 1,
        maxFallbackFailures: 0,
        rankedProviderIds: ["vision-stable"]
      }
    });
  });

  it("counts a fallback failure under the vendor:model route that failed, not its vendor", () => {
    const traceId = "trace_route_ids_with_colons";
    const runId = "run_route_ids_with_colons";
    const events = [0, 1].flatMap((turn) => [
      traceEvent(traceId, runId, "model.requested", { model: "support", providerId: "support", turn, requiredModalities: ["text"] }),
      traceEvent(traceId, runId, "model.responded", {
        turn,
        hasToolCalls: false,
        hasHandoff: false,
        modelRouter: {
          routerId: "support",
          providerId: "anthropic:claude-sonnet-4-6",
          policyId: "ordered",
          candidateProviderIds: ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6"],
          rankedProviderIds: ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6"],
          attempt: 2,
          fallbackFailures: ["openai:gpt-4o-mini: 429 rate limited"]
        }
      })
    ]);

    const recommendation = createModelRouteOptimizationRecommendation(events, { routerId: "support" });
    const failures = Object.fromEntries(recommendation.providerStats.map((stat) => [stat.providerId, stat.fallbackFailures]));
    expect(failures).toEqual({ "anthropic:claude-sonnet-4-6": 0, "openai:gpt-4o-mini": 2 });
  });
});
