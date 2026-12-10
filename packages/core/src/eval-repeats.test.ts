import { describe, expect, it } from "vitest";
import {
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  summarizeEvalSuiteResult,
  type AgentSpec,
  type EvalSuite,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

const SUITE: EvalSuite = {
  id: "orders",
  judges: [{ kind: "output.contains", params: { text: "answer" } }],
  cases: [
    { id: "one", input: "first" },
    { id: "two", input: "second" }
  ]
};

/** Answers "answer: <input>" after `delayMs`, except on the calls listed in `wrongOn` (1-based). */
function scripted(options: { readonly delayMs?: number; readonly wrongOn?: readonly number[] } = {}) {
  const seen = { calls: 0, inFlight: 0, maxInFlight: 0, sessions: [] as string[] };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      seen.calls += 1;
      const call = seen.calls;
      seen.inFlight += 1;
      seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
      await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 0));
      seen.inFlight -= 1;
      const user = [...request.messages].reverse().find((message) => message.role === "user");
      return { content: options.wrongOn?.includes(call) ? "no idea" : `answer: ${String(user?.content ?? "")}` };
    }
  };
  return { provider, seen };
}

function runnerWith(provider: ModelProvider) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace });
  const agent: AgentSpec = { id: "agent_orders", name: "Orders", instructions: "Answer.", model: provider.id, sandbox: { mode: "none" } };
  return { runner: new EvalRunner({ runtime, agent }), trace };
}

const finishedEvents = (trace: InMemoryTraceSink) =>
  trace.events.filter((event) => event.kind === "eval.case.finished").map((event) => event.data);

describe("EvalRunner repeats and concurrency", () => {
  it("runs each case once, in order, with no new fields, by default and with (1, 1)", async () => {
    for (const options of [undefined, { repeats: 1, concurrency: 1 }]) {
      const { provider } = scripted();
      const { runner, trace } = runnerWith(provider);
      const result = await runner.runSuite(SUITE, options);
      expect(result.caseResults.map((caseResult) => caseResult.output.sessionId)).toEqual(["eval-orders-one", "eval-orders-two"]);
      for (const caseResult of result.caseResults) {
        expect(caseResult).not.toHaveProperty("repeats");
        expect(caseResult).not.toHaveProperty("samples");
        expect(caseResult).not.toHaveProperty("repeat");
      }
      expect(finishedEvents(trace).map((data) => data.caseId)).toEqual(["one", "two"]);
      expect(finishedEvents(trace).every((data) => !("repeat" in data))).toBe(true);
      const started = trace.events.find((event) => event.kind === "eval.suite.started")!.data;
      expect(Object.keys(started).sort()).toEqual(["agentId", "caseCount", "suiteId"]);
      expect(JSON.stringify(summarizeEvalSuiteResult(result))).not.toContain("repeats");
    }
  });

  it("runs each case `repeats` times and reports pass rate, mean and standard deviation", async () => {
    const { provider, seen } = scripted({ wrongOn: [2] });
    const { runner, trace } = runnerWith(provider);
    const result = await runner.runSuite(SUITE, { repeats: 3 });

    expect(seen.calls).toBe(6);
    const [one, two] = result.caseResults;
    expect(one!.samples!.map((sample) => [sample.repeat, sample.passed, sample.output.sessionId])).toEqual([
      [1, true, "eval-orders-one-r1"],
      [2, false, "eval-orders-one-r2"],
      [3, true, "eval-orders-one-r3"]
    ]);
    expect(one!.repeats).toMatchObject({ runs: 3, passedRuns: 2, passRate: 2 / 3, meanScore: 2 / 3, minScore: 0, maxScore: 1 });
    expect(one!.repeats!.stddevScore).toBeCloseTo(Math.sqrt(2) / 3, 12);
    expect(one).toMatchObject({ passed: false, score: 2 / 3, runId: one!.samples![1]!.runId });
    expect(two).toMatchObject({ passed: true, score: 1, repeats: { runs: 3, passedRuns: 3, passRate: 1, stddevScore: 0 } });
    expect(one).not.toHaveProperty("repeat");
    expect(two).not.toHaveProperty("repeat");
    expect(result).toMatchObject({ passed: false, passedCases: 1, failedCases: 1, score: (2 / 3 + 1) / 2 });

    expect(finishedEvents(trace).map((data) => `${String(data.caseId)}#${String(data.repeat)}`)).toEqual([
      "one#1", "one#2", "one#3", "two#1", "two#2", "two#3"
    ]);
    expect(summarizeEvalSuiteResult(result).cases).toMatchObject([
      { id: "one", repeats: { runs: 3, passedRuns: 2 } },
      { id: "two", repeats: { runs: 3, passedRuns: 3 } }
    ]);
  });

  it("suffixes a case's own session id per repeat, so repeats do not share a session", async () => {
    const { provider } = scripted();
    const { runner } = runnerWith(provider);
    const result = await runner.runSuite({ id: "s", cases: [{ id: "c", input: "x", sessionId: "customer-7" }] }, { repeats: 2 });
    expect(result.caseResults[0]!.samples!.map((sample) => sample.output.sessionId)).toEqual(["customer-7-r1", "customer-7-r2"]);
  });

  it("overlaps runs up to `concurrency`, and keeps suite order", async () => {
    const sequential = scripted({ delayMs: 20 });
    await runnerWith(sequential.provider).runner.runSuite(SUITE, { repeats: 2 });
    expect(sequential.seen.maxInFlight).toBe(1);

    const parallel = scripted({ delayMs: 20 });
    const { runner, trace } = runnerWith(parallel.provider);
    const result = await runner.runSuite(SUITE, { repeats: 2, concurrency: 2 });
    expect(parallel.seen.maxInFlight).toBe(2);
    expect(result.caseResults.map((caseResult) => caseResult.id)).toEqual(["one", "two"]);
    expect(result.caseResults.flatMap((caseResult) => caseResult.samples!.map((sample) => sample.repeat))).toEqual([1, 2, 1, 2]);
    expect(finishedEvents(trace)).toHaveLength(4);
    expect(result.passed).toBe(true);
  });

  it("starts no new run once one throws, so a rejected suite does not keep running in the background", async () => {
    const { provider, seen } = scripted({ delayMs: 10 });
    const { runner } = runnerWith(provider);
    const suite: EvalSuite = {
      id: "broken",
      cases: Array.from({ length: 10 }, (_, index) => ({
        id: `c${index}`,
        input: `q${index}`,
        // An invalid case-level regex throws when the case is scored, outside the per-case catch.
        ...(index === 0 ? { judges: [{ kind: "output.regex" as const, params: { pattern: "(" } }] } : {})
      }))
    };
    await expect(runner.runSuite(suite, { concurrency: 2 })).rejects.toThrow(/Invalid regular expression/);
    const atRejection = seen.calls;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(seen.calls).toBe(atRejection);
    expect(atRejection).toBeLessThanOrEqual(2);
  });

  it("refuses repeats or concurrency that are not positive integers, before any run", async () => {
    const { provider, seen } = scripted();
    const { runner } = runnerWith(provider);
    await expect(runner.runSuite(SUITE, { repeats: 0 })).rejects.toThrow("Eval repeats must be a positive integer; got 0.");
    await expect(runner.runSuite(SUITE, { concurrency: 1.5 })).rejects.toThrow("Eval concurrency must be a positive integer; got 1.5.");
    expect(seen.calls).toBe(0);
  });
});
