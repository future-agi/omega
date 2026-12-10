import { describe, expect, it } from "vitest";
import {
  AgentOptimizer,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type EvalSuite,
  type ModelProvider,
  type ModelResponse,
  type SimulationScenario
} from "./index.js";
import { promoteOptimizerWinnerToRelease } from "./optimization-promotion.js";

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
  name: "Optimized Agent",
  instructions: "Optimized instructions.",
  model: "optimized-model"
};

const failingAgent: AgentSpec = {
  ...baselineAgent,
  id: "agent_failing",
  name: "Failing Agent",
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

async function runOptimizerWithWinner() {
  return new AgentOptimizer({
    candidates: [
      { id: "baseline", agent: baselineAgent },
      { id: "optimized", agent: optimizedAgent }
    ],
    evalSuites: [suite],
    simulationScenarios: [scenario],
    constraints: { minImprovement: 0.01 },
    runtimeFactory: () =>
      new OmegaRuntime({
        providers: new ProviderRegistry()
          .register(new FixedProvider("baseline-model", "not ready"))
          .register(new FixedProvider("optimized-model", "ready to ship"))
      })
  }).run();
}

async function runOptimizerWithoutWinner() {
  return new AgentOptimizer({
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
}

describe("promoteOptimizerWinnerToRelease", () => {
  it("promotes a proven winner through the release readiness gate", async () => {
    const result = await runOptimizerWithWinner();
    expect(result.accepted).toBe(true);

    const promotion = promoteOptimizerWinnerToRelease(result, {
      environment: "production",
      promotedBy: "release-bot",
      reason: "Optimizer winner beat baseline under constraints."
    });

    expect(promotion.status).toBe("promoted");
    expect(promotion.selectedCandidateId).toBe("optimized");
    // The gated record is genuinely ready (the optimization gate is required and discriminating).
    expect(promotion.release?.status).toBe("ready");
    expect(promotion.promotedRelease).toBeDefined();
    expect(promotion.promotedRelease?.status).toBe("promoted");
    expect(promotion.promotedRelease?.agentId).toBe("agent_optimized");
    expect(promotion.promotedRelease?.environment).toBe("production");
    // The optimizer evidence rode along into the release record.
    expect(promotion.release?.evidence.some((item) => item.id === `opt_${result.id}`)).toBe(true);
    expect(promotion.release?.evidence.some((item) => item.kind === "optimization_run")).toBe(true);
    expect(promotion.promotedRelease?.metadata?.promotedFromOptimizationId).toBe(result.id);
    // The required optimization gate actually passed.
    const optimizationGate = promotion.release?.gates.find((gate) => gate.kind === "optimization");
    expect(optimizationGate?.required).toBe(true);
    expect(optimizationGate?.status).toBe("passed");
  });

  it("blocks (no release) when the optimizer found no proven winner", async () => {
    const result = await runOptimizerWithoutWinner();
    expect(result.accepted).toBe(false);

    const promotion = promoteOptimizerWinnerToRelease(result);

    expect(promotion.status).toBe("blocked");
    expect(promotion.accepted).toBe(false);
    expect(promotion.promotedRelease).toBeUndefined();
    expect(promotion.release).toBeUndefined();
    expect(promotion.reason).toBeDefined();
    expect(promotion.selectedCandidateId).toBe("baseline");
  });

  it("blocks (record built, not promoted) when a required gate the optimizer cannot satisfy is demanded", async () => {
    const result = await runOptimizerWithWinner();
    expect(result.accepted).toBe(true);

    // Demand a manual approval the optimizer evidence cannot supply: the record is
    // built (carrying optimizer evidence) but the readiness gate refuses promotion.
    const promotion = promoteOptimizerWinnerToRelease(result, {
      policy: {
        id: "optimizer-promotion-strict",
        name: "Strict",
        requireContract: false,
        requireOptimizationEvidence: true,
        requireOptimizationAccepted: true,
        requireManualApproval: true,
        allowWarnings: true
      }
    });

    expect(promotion.status).toBe("blocked");
    expect(promotion.release).toBeDefined();
    expect(promotion.release?.status).not.toBe("ready");
    expect(promotion.promotedRelease).toBeUndefined();
    expect(promotion.reason).toContain("not ready");
  });
});
