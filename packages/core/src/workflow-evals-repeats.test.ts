import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  WorkflowEvalRunner,
  summarizeWorkflowEvalSuiteResult,
  type AgentSpec,
  type AgentWorkflow,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type WorkflowEvalSuite
} from "./index.js";

const SUITE: WorkflowEvalSuite = {
  id: "orders",
  judges: [{ kind: "output.contains", params: { text: "answer" } }],
  cases: [
    { id: "one", input: "first" },
    { id: "two", input: "second" }
  ]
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

function runnerWith(provider: ModelProvider) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace });
  const agent: AgentSpec = { id: "agent_orders", name: "Orders", instructions: "Answer.", model: provider.id, sandbox: { mode: "none" } };
  return { runner: new WorkflowEvalRunner({ runtime, workflow: WORKFLOW, agents: [agent] }), trace };
}

const runSessions = (trace: InMemoryTraceSink) =>
  trace.events.filter((event) => event.kind === "run.started").map((event) => event.data.sessionId);

describe("WorkflowEvalRunner repeats", () => {
  it("runs each case once, in the case's own session, with no new fields, by default and with repeats 1", async () => {
    for (const options of [undefined, { repeats: 1 }]) {
      const { provider, seen } = scripted();
      const { runner, trace } = runnerWith(provider);
      const result = await runner.runSuite(SUITE, options);
      expect(seen.calls).toBe(2);
      expect(runSessions(trace)).toEqual(["workflow-eval-orders-one", "workflow-eval-orders-two"]);
      for (const caseResult of result.caseResults) {
        expect(caseResult).not.toHaveProperty("repeats");
        expect(caseResult).not.toHaveProperty("samples");
        expect(caseResult).not.toHaveProperty("repeat");
      }
      const started = trace.events.find((event) => event.kind === "eval.suite.started")!.data;
      expect(started).not.toHaveProperty("repeats");
      expect(JSON.stringify(summarizeWorkflowEvalSuiteResult(result))).not.toContain("repeats");
    }
  });

  it("runs each case `repeats` times, each run in its own session, and reports pass rate, mean and spread", async () => {
    const { provider, seen } = scripted([2]);
    const { runner, trace } = runnerWith(provider);
    const result = await runner.runSuite(SUITE, { repeats: 3 });

    expect(seen.calls).toBe(6);
    expect(runSessions(trace)).toEqual([
      "workflow-eval-orders-one-r1", "workflow-eval-orders-one-r2", "workflow-eval-orders-one-r3",
      "workflow-eval-orders-two-r1", "workflow-eval-orders-two-r2", "workflow-eval-orders-two-r3"
    ]);

    const [one, two] = result.caseResults;
    expect(one!.repeats).toEqual({
      runs: 3,
      passedRuns: 2,
      passRate: 2 / 3,
      meanScore: 2 / 3,
      stddevScore: expect.closeTo(Math.sqrt(2) / 3, 10),
      minScore: 0,
      maxScore: 1
    });
    expect(one!.passed).toBe(false);
    expect(one!.score).toBeCloseTo(2 / 3, 10);
    expect(one!.samples!.map((sample) => [sample.repeat, sample.passed, sample.score])).toEqual([[1, true, 1], [2, false, 0], [3, true, 1]]);
    // The representative is the first failing run, without a `repeat` of its own.
    expect(one!.workflowRunId).toBe(one!.samples![1]!.workflowRunId);
    expect(one).not.toHaveProperty("repeat");

    expect(two!.repeats).toMatchObject({ runs: 3, passedRuns: 3, passRate: 1, meanScore: 1, stddevScore: 0, minScore: 1, maxScore: 1 });
    expect(two!.passed).toBe(true);
    expect(result.passedCases).toBe(1);
    expect(result.failedCases).toBe(1);
    expect(result.score).toBeCloseTo((2 / 3 + 1) / 2, 10);

    const started = trace.events.find((event) => event.kind === "eval.suite.started")!.data;
    expect(started.repeats).toBe(3);
    const finished = trace.events.filter((event) => event.kind === "eval.case.finished").map((event) => [event.data.caseId, event.data.repeat]);
    expect(finished).toEqual([["one", 1], ["one", 2], ["one", 3], ["two", 1], ["two", 2], ["two", 3]]);

    const summary = summarizeWorkflowEvalSuiteResult(result) as { cases: { id: string; repeats?: { runs: number; passedRuns: number } }[] };
    expect(summary.cases.map((entry) => [entry.id, entry.repeats?.runs, entry.repeats?.passedRuns])).toEqual([["one", 3, 2], ["two", 3, 3]]);
  });

  it("refuses a repeats value that is not a positive integer before any workflow runs", async () => {
    for (const repeats of [0, -1, 1.5, Number.NaN]) {
      const { provider, seen } = scripted();
      const { runner } = runnerWith(provider);
      await expect(runner.runSuite(SUITE, { repeats })).rejects.toThrow(`Eval repeats must be a positive integer; got ${String(repeats)}.`);
      expect(seen.calls).toBe(0);
    }
  });
});
