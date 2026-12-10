import { describe, expect, it } from "vitest";
import {
  AgentOptimizer,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  WorkflowOptimizer,
  summarizeOptimizationResult,
  summarizeWorkflowOptimizationResult,
  type AgentSpec,
  type AgentWorkflow,
  type EvalSuite,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SimulationScenario,
  type WorkflowEvalSuite
} from "./index.js";

/** Answers "answer: <input>", except on the calls listed in `wrongOn` (1-based), where it answers "no idea". */
function scripted(wrongOn: readonly number[] = []) {
  const seen = { calls: 0 };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      seen.calls += 1;
      const user = [...request.messages].reverse().find((message) => message.role === "user");
      return { content: wrongOn.includes(seen.calls) ? "no idea" : `answer: ${String(user?.content ?? "")}` };
    }
  };
  return { provider, seen };
}

const agent: AgentSpec = { id: "agent_orders", name: "Orders", instructions: "Answer.", model: "scripted-model", sandbox: { mode: "none" } };

const runtimeFor = (provider: ModelProvider) => () =>
  new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace: new InMemoryTraceSink() });

const EVAL_SUITE: EvalSuite = {
  id: "orders",
  judges: [{ kind: "output.contains", params: { text: "answer" } }],
  cases: [{ id: "one", input: "first" }]
};

const SCENARIO: SimulationScenario = {
  id: "orders-conversation",
  turns: [{ id: "turn-1", input: "first", judges: [{ kind: "output.contains", params: { text: "answer" } }] }]
};

const WORKFLOW: AgentWorkflow = {
  id: "orders-flow",
  name: "Orders Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "answer", kind: "agent", config: { agentId: "agent_orders" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.answer.content" } }
  ],
  edges: [
    { id: "input-answer", source: "input", target: "answer" },
    { id: "answer-final", source: "answer", target: "final" }
  ]
};

const WORKFLOW_SUITE: WorkflowEvalSuite = {
  id: "orders",
  judges: [{ kind: "output.contains", params: { text: "answer" } }],
  cases: [{ id: "one", input: "first" }]
};

describe("AgentOptimizer repeats", () => {
  it("runs each eval case `repeats` times per candidate and scores the candidate on the mean", async () => {
    const { provider, seen } = scripted([2]);
    const result = await new AgentOptimizer({
      candidates: [{ id: "baseline", agent }],
      evalSuites: [EVAL_SUITE],
      repeats: 4,
      trace: new InMemoryTraceSink(),
      runtimeFactory: runtimeFor(provider)
    }).run();

    expect(seen.calls).toBe(4);
    const caseResult = result.baseline.evalResults[0]!.caseResults[0]!;
    expect(caseResult.repeats).toMatchObject({ runs: 4, passedRuns: 3, passRate: 0.75, meanScore: 0.75, minScore: 0, maxScore: 1 });
    expect(result.baseline.score).toBeCloseTo(0.75, 10);
    expect(result.baseline.passed).toBe(false);

    const summary = summarizeOptimizationResult(result) as {
      repeats?: number;
      candidates: { evals: { cases?: { id: string; repeats: { runs: number; passedRuns: number } }[] }[] }[];
    };
    expect(summary.repeats).toBe(4);
    expect(summary.candidates[0]!.evals[0]!.cases).toEqual([
      { id: "one", repeats: expect.objectContaining({ runs: 4, passedRuns: 3 }) }
    ]);
  });

  it("refuses repeats that is not a positive integer before any candidate runs, with simulation scenarios only", async () => {
    for (const repeats of [0, 2.5]) {
      const { provider, seen } = scripted();
      let runtimes = 0;
      const trace = new InMemoryTraceSink();
      await expect((async () => new AgentOptimizer({
        candidates: [{ id: "baseline", agent }],
        simulationScenarios: [SCENARIO],
        repeats,
        trace,
        runtimeFactory: () => {
          runtimes += 1;
          return runtimeFor(provider)();
        }
      }).run())()).rejects.toThrow(`Eval repeats must be a positive integer; got ${repeats}.`);
      expect(runtimes).toBe(0);
      expect(seen.calls).toBe(0);
      expect(trace.events).toEqual([]);
    }
  });
});

describe("WorkflowOptimizer repeats", () => {
  it("runs each workflow eval case `repeats` times per candidate and scores the candidate on the mean", async () => {
    const { provider, seen } = scripted([1]);
    const result = await new WorkflowOptimizer({
      candidates: [{ id: "baseline", workflow: WORKFLOW, agents: [agent] }],
      evalSuites: [WORKFLOW_SUITE],
      repeats: 2,
      trace: new InMemoryTraceSink(),
      runtimeFactory: runtimeFor(provider)
    }).run();

    expect(seen.calls).toBe(2);
    const caseResult = result.baseline.evalResults[0]!.caseResults[0]!;
    expect(caseResult.repeats).toMatchObject({ runs: 2, passedRuns: 1, passRate: 0.5, meanScore: 0.5, stddevScore: 0.5 });
    expect(result.baseline.score).toBeCloseTo(0.5, 10);

    const summary = summarizeWorkflowOptimizationResult(result) as {
      repeats?: number;
      candidates: { evals: { cases?: { id: string; repeats: { runs: number } }[] }[] }[];
    };
    expect(summary.repeats).toBe(2);
    expect(summary.candidates[0]!.evals[0]!.cases).toEqual([{ id: "one", repeats: expect.objectContaining({ runs: 2 }) }]);
  });

  it("refuses repeats that is not a positive integer before any candidate runs", async () => {
    for (const repeats of [0, 2.5]) {
      const { provider, seen } = scripted();
      let runtimes = 0;
      const trace = new InMemoryTraceSink();
      await expect((async () => new WorkflowOptimizer({
        candidates: [{ id: "baseline", workflow: WORKFLOW, agents: [agent] }],
        evalSuites: [WORKFLOW_SUITE],
        repeats,
        trace,
        runtimeFactory: () => {
          runtimes += 1;
          return runtimeFor(provider)();
        }
      }).run())()).rejects.toThrow(`Eval repeats must be a positive integer; got ${repeats}.`);
      expect(runtimes).toBe(0);
      expect(seen.calls).toBe(0);
      expect(trace.events).toEqual([]);
    }
  });
});
