import { describe, expect, it, vi } from "vitest";
import { EvalRunner, parseEvalSuite, summarizeEvalSuiteResult, type EvalJudgeSpec, type EvalSuite } from "./evals.js";
import { agent, evalSuite } from "./framework.js";
import type { GuardrailCheck } from "./guardrails.js";
import { ProviderRegistry } from "./models.js";
import { createRegressionSuiteFromEvalResult } from "./regression.js";
import { OmegaRuntime } from "./runtime.js";
import { SimulationRunner } from "./simulation.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { Message, ModelProvider, ModelRequest, ModelResponse, RunOutput } from "./types.js";

class ConversationModel implements ModelProvider {
  readonly id = "conversation-fixture";
  readonly supports = ["text"] as const;
  readonly seen: Message[][] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(structuredClone(request.messages));
    const user = [...request.messages].reverse().find((message) => message.role === "user");
    const previous = [...request.messages].reverse().find((message) => message.role === "assistant");
    if (user?.content === "Choose a colour.") return { content: "amber" };
    if (user?.content === "Repeat your answer.") return { content: previous ? `${String(previous.content)} again` : "missing history" };
    return { content: previous ? `Done: ${String(previous.content)}` : "missing history" };
  }
}

function fixture(guardrail?: GuardrailCheck) {
  const model = new ConversationModel();
  const trace = new InMemoryTraceSink();
  // Low-level runners take AgentSpec, not the framework's OmegaAgent wrapper.
  const spec = agent({
    id: "conversation-agent", name: "Conversation", instructions: "Answer the user.",
    model: model.id, tools: [], memory: false, learning: false,
    ...(guardrail !== undefined ? { guardrails: [{ id: guardrail.id, description: "Check this turn.", severity: "block" as const }] } : {})
  }).spec;
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), trace,
    ...(guardrail !== undefined ? { guardrailChecks: [guardrail] } : {}) });
  return { model, trace, spec, runtime, runner: new EvalRunner({ runtime, agent: spec }) };
}

const turns = [
  { input: "Choose a colour.", expectedOutput: "amber" },
  { input: "Repeat your answer.", expectedOutput: "amber again" },
  { input: "Finish.", expectedOutput: "Done: amber again" }
];

function conversationSuite(middleReference = "amber again"): EvalSuite {
  return parseEvalSuite({
    id: "conversation", passThreshold: 0.5,
    judges: [{ kind: "output.exact", params: { text: "suite fallback" } }],
    cases: [{ id: "three-turns", turns: turns.map((turn, index) => index === 1 ? { ...turn, expectedOutput: middleReference } : { ...turn }) }]
  });
}

function conversationMessages(messages: Message[]): Message[] {
  return messages.filter((message) => message.role !== "system");
}

describe("conversation eval cases", () => {
  it("replays actual answers across three turns and reports per-turn and mean scores", async () => {
    const { model, trace, runner } = fixture();
    const suite = conversationSuite();
    const result = await runner.runSuite(suite);
    const item = result.caseResults[0]!;
    expect(result).toMatchObject({ passed: true, score: 1, passedCases: 1, failedCases: 0 });
    expect(item.turnResults?.map((turn) => [turn.turn, turn.passed, turn.score, turn.expectedOutput])).toEqual([
      [1, true, 1, "amber"], [2, true, 1, "amber again"], [3, true, 1, "Done: amber again"]
    ]);
    expect(model.seen).toHaveLength(3);
    expect(conversationMessages(model.seen[1]!)).toEqual([
      { role: "user", content: "Choose a colour." },
      expect.objectContaining({ role: "assistant", content: "amber" }),
      { role: "user", content: "Repeat your answer." }
    ]);
    expect(model.seen[2]!.slice(1)).toEqual([
      ...item.turnResults![1]!.output.messages.slice(1), { role: "user", content: "Finish." }
    ]);
    expect(model.seen.every((messages) => messages.filter((message) => message.role === "system").length === 1)).toBe(true);
    expect(new Set(item.turnResults!.map((turn) => turn.output.sessionId))).toEqual(new Set(["eval-conversation-three-turns"]));
    expect(suite.judges?.[0]?.params).toEqual({ text: "suite fallback" });
    const records = trace.events.filter((event) => event.kind === "eval.case.finished");
    expect(records).toHaveLength(1);
    expect(records[0]?.data.turns).toEqual(expect.arrayContaining([
      expect.objectContaining({ turn: 1, passed: true, score: 1 }),
      expect.objectContaining({ turn: 3, passed: true, score: 1 })
    ]));
    expect(summarizeEvalSuiteResult(result).cases).toEqual([
      expect.objectContaining({ turns: [
        expect.objectContaining({ turn: 1, input: turns[0]!.input, output: "amber", expectedOutput: "amber" }),
        expect.objectContaining({ turn: 2, output: "amber again" }),
        expect.objectContaining({ turn: 3, output: "Done: amber again" })
      ] })
    ]);
  });

  it("fails the case on a middle-turn mismatch but runs and reports the later turn using the actual answer", async () => {
    const { model, runner } = fixture();
    const result = await runner.runSuite(conversationSuite("a reference the model never said"));
    const item = result.caseResults[0]!;
    expect(result).toMatchObject({ passed: false, passedCases: 0, failedCases: 1 });
    expect(item.passed).toBe(false);
    expect(item.score).toBeCloseTo(2 / 3);
    expect(item.turnResults?.map((turn) => turn.passed)).toEqual([true, false, true]);
    expect(model.seen).toHaveLength(3);
    expect(JSON.stringify(model.seen[2])).toContain("amber again");
    expect(JSON.stringify(model.seen)).not.toContain("a reference the model never said");
  });

  it("carries explicit history with memory disabled, without replacing the single-input run path", async () => {
    const { spec, runtime, runner } = fixture();
    const run = vi.spyOn(runtime, "run");
    const result = await runner.runSuite(conversationSuite());
    expect(spec.memory?.enabled).not.toBe(true);
    expect(run.mock.calls[0]?.[1].history).toEqual([]);
    expect(run.mock.calls[1]?.[1].history).toEqual(result.caseResults[0]!.turnResults![0]!.output.messages.slice(1));
    expect(result.caseResults[0]!.turnResults!.every((turn) => turn.output.memoriesWritten.length === 0)).toBe(true);
  });

  it("keeps case and repeat histories isolated even when conversations run concurrently", async () => {
    const { runtime, runner } = fixture();
    const run = vi.spyOn(runtime, "run");
    const suite = conversationSuite();
    const result = await runner.runSuite({ ...suite, cases: [suite.cases[0]!, { ...suite.cases[0]!, id: "other" }] }, { repeats: 2, concurrency: 4 });
    expect(result.passed).toBe(true);
    expect(result.caseResults).toHaveLength(2);
    const starts = run.mock.calls.filter(([, input]) => input.input === "Choose a colour.");
    expect(starts).toHaveLength(4);
    expect(starts.every(([, input]) => input.history?.length === 0)).toBe(true);
    expect(new Set(starts.map(([, input]) => input.sessionId)).size).toBe(4);
    expect(result.caseResults[0]!.samples?.every((sample) => sample.turnResults?.length === 3)).toBe(true);
  });

  it("replays tool calls, tool replies and structured content without reconstructing them from final text", async () => {
    const { runtime, runner, spec } = fixture();
    const transcript: Message[] = [
      { role: "system", content: spec.instructions },
      { role: "user", content: "Choose a colour." },
      { role: "assistant", content: "Looking.", toolCalls: [{ id: "colour-call", name: "colour.lookup", arguments: {} }] },
      { role: "tool", name: "colour.lookup", toolCallId: "colour-call", content: "amber" },
      { role: "system", content: "Keep this in-run instruction." },
      { role: "assistant", content: [{ type: "text", text: "amber" }] }
    ];
    const run = vi.spyOn(runtime, "run");
    run.mockResolvedValueOnce({ id: "first", traceId: "first-trace", agentId: spec.id,
      sessionId: "eval-conversation-three-turns", content: "amber", messages: transcript,
      toolResults: [], learningItems: [], memoriesWritten: [] });
    await runner.runSuite(conversationSuite());
    expect(run.mock.calls[1]?.[1].history).toEqual(transcript.slice(1));
    expect(run.mock.calls[1]?.[1].history).not.toBe(transcript);
  });

  it("records a thrown middle turn as failed and continues without inventing an assistant reply", async () => {
    const { runtime, runner } = fixture();
    const actual = runtime.run.bind(runtime);
    const run = vi.spyOn(runtime, "run").mockImplementation((spec, input, options) => {
      if (input.input === "Repeat your answer.") return Promise.reject(new Error("scripted turn failure"));
      return actual(spec, input, options);
    });
    const suite = parseEvalSuite({ id: "error", judges: [{ kind: "output.exact" }], cases: [{ id: "case", turns: [
      turns[0], turns[1], { input: "Finish.", expectedOutput: "Done: amber" }
    ] }] });
    const result = await runner.runSuite(suite);
    expect(result.caseResults[0]?.turnResults?.map((turn) => turn.passed)).toEqual([true, false, true]);
    expect(result.caseResults[0]?.turnResults?.[1]).toMatchObject({ score: 0, error: "scripted turn failure" });
    expect(run.mock.calls[2]?.[1].history).toEqual([
      { role: "user", content: "Choose a colour." }, expect.objectContaining({ role: "assistant", content: "amber" })
    ]);
  });

  it.each(["provider", "guardrail"] as const)("never replays unchecked input after a middle-turn %s failure", async (failure) => {
    const raw = "private fixture text";
    const sanitized = "[masked fixture]";
    const { model, runner } = fixture({
      id: "check-input", stages: ["input"], check: ({ text }) => {
        if (text !== raw) return { action: "pass" };
        if (failure === "guardrail") throw new Error("input check failed");
        return { action: "redact", text: sanitized };
      }
    });
    const generate = model.generate.bind(model);
    vi.spyOn(model, "generate").mockImplementation(async (request) => {
      if (request.messages.at(-1)?.content === sanitized) {
        model.seen.push(structuredClone(request.messages));
        throw new Error("provider failed after redaction");
      }
      return generate(request);
    });
    const result = await runner.runSuite(parseEvalSuite({
      id: "safe-failure", judges: [{ kind: "output.exact" }], cases: [{ id: "case", turns: [
        turns[0], { input: raw, expectedOutput: "unused" }, { input: "Finish.", expectedOutput: "Done: amber" }
      ] }]
    }));
    expect(result.caseResults[0]?.turnResults?.map((turn) => turn.passed)).toEqual([true, false, true]);
    expect(result.caseResults[0]?.turnResults?.[1]?.error).toContain(failure === "guardrail" ? "input check failed" : "provider failed after redaction");
    expect(JSON.stringify(model.seen)).not.toContain(raw);
    expect(conversationMessages(model.seen.at(-1)!)).toEqual([
      { role: "user", content: "Choose a colour." },
      expect.objectContaining({ role: "assistant", content: "amber" }),
      { role: "user", content: "Finish." }
    ]);
    if (failure === "provider") expect(JSON.stringify(model.seen[1])).toContain(sanitized);
  });

  it.each(["eval", "simulation"] as const)("preserves safe history and the refusal after an input block in %s", async (mode) => {
    const blocked = "blocked fixture text";
    const refusal = "This turn was refused.";
    const { model, runner, runtime, spec } = fixture({
      id: "block-input", stages: ["input"], check: ({ text }) => text === blocked
        ? { action: "block", reason: "fixture policy", message: refusal } : { action: "pass" }
    });
    const inputs = ["Choose a colour.", blocked, "Finish."];
    if (mode === "eval") {
      await runner.runSuite({ id: "blocked", cases: [{ id: "case", turns: inputs.map((input) => ({ input })) }] });
    } else {
      await new SimulationRunner({ runtime, agent: spec }).runScenario({
        id: "blocked", transcript: "replay", turns: inputs.map((input, index) => ({ id: `turn-${index + 1}`, input }))
      } as SimulationScenarioWithTranscript);
    }
    expect(model.seen).toHaveLength(2);
    expect(conversationMessages(model.seen[1]!)).toEqual([
      { role: "user", content: "Choose a colour." },
      expect.objectContaining({ role: "assistant", content: "amber" }),
      { role: "assistant", content: refusal },
      { role: "user", content: "Finish." }
    ]);
    expect(JSON.stringify(model.seen)).not.toContain(blocked);
  });

  it("exports a failed two-turn conversation that still fails after JSON regression replay", async () => {
    const { runner } = fixture();
    const suite = parseEvalSuite({ id: "regression", judges: [{ kind: "output.exact" }], cases: [{ id: "case", turns: [
      turns[0], { input: "Repeat your answer.", expectedOutput: "amber" }
    ] }] });
    const result = await runner.runSuite(suite);
    expect(result.passed).toBe(false);
    // The CLI writes this exporter result directly with JSON.stringify.
    const exported = parseEvalSuite(JSON.parse(JSON.stringify(createRegressionSuiteFromEvalResult(result))));
    expect(exported.cases[0]?.turns).toEqual(suite.cases[0]?.turns);
    expect(Object.hasOwn(exported.cases[0]!, "input")).toBe(false);
    const replay = await fixture().runner.runSuite(exported);
    expect(replay.passed).toBe(false);
    expect(replay.caseResults[0]?.turnResults?.map((turn) => turn.passed)).toEqual([true, false]);
  });

  it.each(["conversationJudgeSpecs", "turnResults"] as const)("ignores inherited %s when exporting single-input failures without changing conversations", async (field) => {
    const { runner, trace } = fixture();
    const conversation = conversationSuite("not amber");
    const suite: EvalSuite = { ...conversation, cases: [
      { id: "single", input: "Choose a colour." }, ...conversation.cases
    ] };
    const original = Object.getOwnPropertyDescriptor(Object.prototype, field);
    let result: Awaited<ReturnType<typeof runner.runSuite>>;
    let exported: EvalSuite;
    let summary: ReturnType<typeof summarizeEvalSuiteResult>;
    try {
      Object.defineProperty(Object.prototype, field, { configurable: true, writable: true,
        value: field === "conversationJudgeSpecs" ? [{ kind: "output.contains", params: { text: "" } }] : [] });
      result = await runner.runSuite(suite);
      exported = createRegressionSuiteFromEvalResult(result);
      summary = summarizeEvalSuiteResult(result);
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, field);
      else Object.defineProperty(Object.prototype, field, original);
    }
    // Assertions and replay happen only after the global prototype has been restored.
    expect(result.caseResults[0]?.passed).toBe(false);
    expect(Object.hasOwn(result.caseResults[0]!, field)).toBe(false);
    expect(exported.cases[0]?.input).toBe(suite.cases[0]?.input);
    expect(Object.hasOwn(exported.cases[0]!, "input")).toBe(true);
    expect(Object.hasOwn(exported.cases[0]!, "turns")).toBe(false);
    expect(exported.cases[0]?.judges).toEqual(result.caseResults[0]?.judgeSpecs);
    expect(exported.cases[1]?.turns).toEqual(conversation.cases[0]?.turns);
    expect(exported.cases[1]?.judges).toEqual(suite.judges);
    const records = trace.events.filter((event) => event.kind === "eval.case.finished");
    expect(records).toHaveLength(2);
    expect(Object.hasOwn(records[0]!.data, "turns")).toBe(false);
    expect(records[1]?.data.turns).toHaveLength(3);
    expect(summary.cases).toEqual([
      expect.not.objectContaining({ turns: expect.anything() }),
      expect.objectContaining({ turns: expect.arrayContaining([expect.objectContaining({ turn: 3 })]) })
    ]);
    const replay = await fixture().runner.runSuite(parseEvalSuite(JSON.parse(JSON.stringify(exported))));
    expect(replay.caseResults[0]?.passed).toBe(false);
    expect(replay.caseResults[0]?.judgeResults).toEqual(result.caseResults[0]?.judgeResults);
    expect(replay.caseResults[1]?.turnResults?.map((turn) => [turn.passed, turn.score])).toEqual(
      result.caseResults[1]?.turnResults?.map((turn) => [turn.passed, turn.score])
    );
  });

  it.each(["passed", "failed"] as const)("ignores a throwing inherited expectedOutput getter while aggregating a %s reference-free conversation", async (outcome) => {
    const { runner, trace, model } = fixture();
    const suite: EvalSuite = { id: "reference-free", judges: [
      { kind: "output.contains", params: { text: outcome === "passed" ? "amber" : "not amber" } }
    ], cases: [{ id: "case", turns: [
      { input: "Choose a colour." }, { input: "Repeat your answer." }
    ] }] };
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "expectedOutput");
    let getterReads = 0;
    let result: Awaited<ReturnType<typeof runner.runSuite>> | undefined;
    let runError: unknown;
    try {
      Object.defineProperty(Object.prototype, "expectedOutput", { configurable: true, get() {
        getterReads += 1;
        throw new Error("Inherited expectedOutput must not be read.");
      } });
      result = await runner.runSuite(suite);
    } catch (error) {
      runError = error;
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "expectedOutput");
      else Object.defineProperty(Object.prototype, "expectedOutput", original);
    }
    // Restore the global prototype before every assertion, including on the failing baseline.
    expect(runError).toBeUndefined();
    expect(getterReads).toBe(0);
    expect(result).toMatchObject({ passed: outcome === "passed", score: outcome === "passed" ? 1 : 0 });
    expect(model.seen).toHaveLength(2);
    const item = result!.caseResults[0]!;
    expect(item.output.content).toBe(outcome === "passed" ? "amber again" : "amber");
    expect(Object.hasOwn(item, "turn")).toBe(false);
    expect(Object.hasOwn(item, "expectedOutput")).toBe(false);
    expect(item.turnResults).toHaveLength(2);
    expect(item.turnResults!.every((turn) => !Object.hasOwn(turn, "expectedOutput"))).toBe(true);
    const records = trace.events.filter((event) => event.kind === "eval.case.finished");
    expect(records).toHaveLength(1);
    expect(records[0]?.data).toMatchObject({ caseId: "case", passed: outcome === "passed" });
    expect(records[0]?.data.turns).toHaveLength(2);
    expect(trace.events.filter((event) => event.kind === "eval.suite.finished")).toHaveLength(1);
  });

  it.each(["finish-event serialization", "summarizeEvalSuiteResult"] as const)("ignores a throwing inherited error getter in %s while preserving own turn errors", async (projection) => {
    const { runtime, runner, trace, spec, model } = fixture();
    const failure = new Error("scripted first-turn failure");
    const run = vi.spyOn(runtime, "run")
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({ id: "successful-run", agentId: spec.id, sessionId: "eval-errors-case", content: "amber",
        messages: [{ role: "user", content: "Choose a colour." }, { role: "assistant", content: "amber" }],
        toolResults: [], learningItems: [], memoriesWritten: [], traceId: "successful-trace" });
    const suite: EvalSuite = { id: "errors", judges: [{ kind: "output.exact", params: { text: "amber" } }],
      cases: [{ id: "case", turns: [{ input: "Fail this turn." }, { input: "Choose a colour." }] }] };
    // Keep the failed representative's own error so unrelated top-level error reads remain safe.
    // Build the summary fixture before pollution to isolate it from finish-event serialization.
    let result = projection === "summarizeEvalSuiteResult" ? await runner.runSuite(suite) : undefined;
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "error");
    let getterReads = 0;
    let projectionError: unknown;
    let serialized: string | undefined;
    try {
      Object.defineProperty(Object.prototype, "error", { configurable: true, get() {
        getterReads += 1;
        throw new Error("Inherited error must not be read.");
      } });
      if (projection === "finish-event serialization") {
        result = await runner.runSuite(suite);
        serialized = JSON.stringify(trace.events.find((event) => event.kind === "eval.case.finished")!.data);
      } else {
        serialized = JSON.stringify(summarizeEvalSuiteResult(result!));
      }
    } catch (error) {
      projectionError = error;
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "error");
      else Object.defineProperty(Object.prototype, "error", original);
    }
    // Restore the descriptor before assertions or Vitest can inspect the failing baseline.
    expect(projectionError).toBeUndefined();
    expect(getterReads).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(model.seen).toHaveLength(0);
    expect(result).toMatchObject({ passed: false, passedCases: 0, failedCases: 1, score: 0.5 });
    const item = result!.caseResults[0]!;
    expect(Object.hasOwn(item, "error")).toBe(true);
    expect(item.error).toBe(failure.message);
    expect(item.turnResults?.map((turn) => [turn.turn, turn.passed, turn.score])).toEqual([
      [1, false, 0], [2, true, 1]
    ]);
    expect(Object.hasOwn(item.turnResults![0]!, "error")).toBe(true);
    expect(item.turnResults![0]!.error).toBe(failure.message);
    expect(Object.hasOwn(item.turnResults![1]!, "error")).toBe(false);
    const projected = JSON.parse(serialized!);
    const projectedCase = projection === "finish-event serialization" ? projected : projected.cases[0];
    expect(projectedCase.error).toBe(failure.message);
    expect(projectedCase.turns).toEqual([
      expect.objectContaining({ turn: 1, passed: false, score: 0, error: failure.message }),
      expect.objectContaining({ turn: 2, passed: true, score: 1 })
    ]);
    expect(Object.hasOwn(projectedCase.turns[0], "error")).toBe(true);
    expect(Object.hasOwn(projectedCase.turns[1], "error")).toBe(false);
    expect(trace.events.filter((event) => event.kind === "eval.case.finished")).toHaveLength(1);
    expect(trace.events.filter((event) => event.kind === "eval.suite.finished")).toHaveLength(1);
  });

  it("ignores inherited expectedOutput in conversation summaries and legacy regression judge recovery", async () => {
    const { runner } = fixture();
    const suite = parseEvalSuite({ id: "legacy-references", judges: [
      { kind: "output.exact", params: { text: "amber again" } }
    ], cases: [{ id: "case", turns: [
      { input: "Choose a colour.", expectedOutput: "not amber" }, { input: "Repeat your answer." }
    ] }] });
    const result = await runner.runSuite(suite);
    const { conversationJudgeSpecs: _specs, ...legacyCase } = result.caseResults[0]!;
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "expectedOutput");
    let exported: EvalSuite;
    let summary: ReturnType<typeof summarizeEvalSuiteResult>;
    try {
      Object.defineProperty(Object.prototype, "expectedOutput", {
        configurable: true, writable: true, value: "inherited reference"
      });
      exported = createRegressionSuiteFromEvalResult({ ...result, caseResults: [legacyCase] });
      summary = summarizeEvalSuiteResult(result);
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "expectedOutput");
      else Object.defineProperty(Object.prototype, "expectedOutput", original);
    }
    expect(exported.cases[0]?.turns).toEqual(suite.cases[0]?.turns);
    expect(exported.cases[0]?.judges).toEqual(suite.judges);
    expect(JSON.stringify(summary)).toBe(JSON.stringify(summarizeEvalSuiteResult(result)));
    const replay = await fixture().runner.runSuite(parseEvalSuite(JSON.parse(JSON.stringify(exported))));
    expect(replay.caseResults[0]?.turnResults?.map((turn) => [turn.passed, turn.score])).toEqual([
      [false, 0], [true, 1]
    ]);
  });

  it("exports unbound suite and case judges so reference-free conversation turns keep their scores", async () => {
    const { runner } = fixture();
    const suite = parseEvalSuite({ id: "unbound", judges: [
      { kind: "output.contains", weight: 2, params: { any: ["Done:", "fallback"] } }
    ], cases: [{ id: "case", judges: [
      { kind: "output.exact", required: false, params: { text: "Done: amber again" } }
    ], turns: [turns[0], { input: "Repeat your answer.", expectedOutput: "not amber" }, { input: "Finish." }] }] });
    const result = await runner.runSuite(suite, { repeats: 2 });
    expect(result.caseResults[0]?.turnResults?.map((turn) => turn.passed)).toEqual([true, false, true]);
    const exported = parseEvalSuite(JSON.parse(JSON.stringify(createRegressionSuiteFromEvalResult(result))));
    expect(exported.cases[0]?.judges).toEqual([...suite.judges!, ...suite.cases[0]!.judges!]);
    expect(exported.cases[0]?.turns?.[2]).toEqual({ input: "Finish." });
    const replay = await fixture().runner.runSuite(exported);
    expect(replay.caseResults[0]?.turnResults?.map((turn) => [turn.passed, turn.score])).toEqual(
      result.caseResults[0]?.turnResults?.map((turn) => [turn.passed, turn.score])
    );
  });

  it.each(["suite", "case"] as const)("exports class-declared %s judges through JSON and reproduces the failed conversation", async (level) => {
    const params = { text: "Done: amber again", all: ["discard all"], any: ["discard any"], note: "preserved" };
    class ReferenceJudge implements EvalJudgeSpec {
      constructor(private readonly minimum: number, private readonly mandatory: boolean) {}
      get id() { return "class-exact"; }
      get kind() { return "output.exact" as const; }
      get weight() { return 3; }
      get threshold() { return this.minimum; }
      get required() { return this.mandatory; }
      get params() { return params; }
    }
    const judge = new ReferenceJudge(0.75, false);
    const suite = parseEvalSuite({
      id: "class-regression",
      ...(level === "suite" ? { judges: [judge] } : {}),
      cases: [{ id: "case", ...(level === "case" ? { judges: [judge] } : {}), turns: [
        turns[0], { input: "Repeat your answer.", expectedOutput: "amber" }, { input: "Finish." }
      ] }]
    });
    const result = await fixture().runner.runSuite(suite);
    expect(result.passed).toBe(false);
    expect(result.caseResults[0]?.turnResults?.map((turn) => [turn.passed, turn.score])).toEqual([
      [true, 1], [false, 0], [true, 1]
    ]);
    const exported = parseEvalSuite(JSON.parse(JSON.stringify(createRegressionSuiteFromEvalResult(result))));
    expect(exported.cases[0]?.judges).toEqual([{
      id: "class-exact", kind: "output.exact", weight: 3, threshold: 0.75, required: false,
      params: { text: "Done: amber again", all: ["discard all"], any: ["discard any"], note: "preserved" }
    }]);
    expect(result.caseResults[0]?.conversationJudgeSpecs?.[0]).not.toBe(judge);
    expect(exported.cases[0]?.turns).toEqual(suite.cases[0]?.turns);
    const replay = await fixture().runner.runSuite(exported);
    expect(replay.passed).toBe(false);
    expect(replay.caseResults[0]?.turnResults?.map((turn) => [turn.passed, turn.score])).toEqual(
      result.caseResults[0]?.turnResults?.map((turn) => [turn.passed, turn.score])
    );
    expect(judge.params).toEqual({ text: "Done: amber again", all: ["discard all"], any: ["discard any"], note: "preserved" });
  });

  it("scores suite and case judges per turn, retaining thresholds, weights and optional references", async () => {
    const { runner } = fixture();
    const result = await runner.runSuite(parseEvalSuite({
      id: "weighted", passThreshold: 0.7,
      judges: [{ kind: "output.contains", weight: 3, threshold: 1, params: { all: ["fallback"], any: ["wrong"] } }],
      cases: [{ id: "case", judges: [{ kind: "output.exact", weight: 1, required: false, params: { text: "fallback" } }], turns: [
        { input: "Choose a colour.", expectedOutput: "amber" },
        { input: "Repeat your answer.", expectedOutput: "amber" },
        { input: "Finish." }
      ] }]
    }));
    const scores = result.caseResults[0]!.turnResults!.map((turn) => turn.score);
    expect(scores).toEqual([1, 0.75, 0]);
    expect(result.caseResults[0]!.turnResults![1]!.judgeResults).toEqual([
      expect.objectContaining({ kind: "output.contains", score: 1, weight: 3 }),
      expect.objectContaining({ kind: "output.exact", score: 0, required: false })
    ]);
    expect(result.caseResults[0]!.score).toBeCloseTo(1.75 / 3);
  });

  it.each([false, true])("preserves class-declared judge fields and turn references (polluted kind: %s)", async (polluted) => {
    const params = { text: "suite fallback", all: ["discard all"], any: ["discard any"], note: "preserved" };
    class ReferenceJudge implements EvalJudgeSpec {
      constructor(private readonly minimum: number, private readonly mandatory: boolean) {}
      get id() { return "class-exact"; }
      get kind() { return "output.exact" as const; }
      get weight() { return 3; }
      get threshold() { return this.minimum; }
      get required() { return this.mandatory; }
      get params() { return params; }
    }
    const { runner } = fixture();
    const settings = [{ threshold: 0, required: true }, { threshold: 1, required: false }];
    const suite = parseEvalSuite({
      id: "declared-judges", passThreshold: 0.25,
      judges: [{ kind: "output.contains", weight: 1 }],
      cases: settings.map(({ threshold, required }, index) => ({
        id: `case-${index}`, judges: [new ReferenceJudge(threshold, required)],
        turns: [turns[0], { input: "Repeat your answer.", expectedOutput: "amber" }, turns[2]]
      }))
    });
    const originalKind = Object.getOwnPropertyDescriptor(Object.prototype, "kind");
    let result: Awaited<ReturnType<typeof runner.runSuite>>;
    try {
      if (polluted) Object.defineProperty(Object.prototype, "kind", {
        configurable: true, writable: true, value: "output.contains"
      });
      result = await runner.runSuite(suite);
    } finally {
      if (polluted) {
        if (originalKind === undefined) Reflect.deleteProperty(Object.prototype, "kind");
        else Object.defineProperty(Object.prototype, "kind", originalKind);
      }
    }
    // Restore Object.prototype before invoking any assertion, including on the failing baseline.
    expect(result).toMatchObject({ passed: true, score: 0.75, passedCases: 2, failedCases: 0 });
    for (const [index, item] of result.caseResults.entries()) {
      const { threshold, required } = settings[index]!;
      expect(item.turnResults?.map((turn) => [turn.passed, turn.score, turn.expectedOutput])).toEqual([
        [true, 1, "amber"], [true, 0.25, "amber"], [true, 1, "Done: amber again"]
      ]);
      expect(item.turnResults?.map((turn) => turn.judgeResults[1])).toEqual([1, 0, 1].map((score) =>
        expect.objectContaining({ id: "class-exact", kind: "output.exact", weight: 3, required,
          score, passed: score >= threshold })
      ));
      expect(item.turnResults?.map((turn) => turn.judgeSpecs[1])).toEqual(
        ["amber", "amber", "Done: amber again"].map((text) => ({
          id: "class-exact", kind: "output.exact", weight: 3, threshold, required,
          params: { text, note: "preserved" }
        }))
      );
    }
    expect(params).toEqual({ text: "suite fallback", all: ["discard all"], any: ["discard any"], note: "preserved" });
  });

  it("builds conversation cases through evalSuite with JSON inputs and per-turn expected output shorthand", async () => {
    const suite = evalSuite({ name: "Conversation shorthand", judges: [{ kind: "output.exact" }], cases: [{
      turns: [{ input: { question: "colour" }, expectedOutput: "amber" }, { input: "Repeat your answer.", expectedOutput: "amber again" }]
    }] });
    expect(suite.cases[0]).toEqual({ id: "case-1", turns: [
      { input: JSON.stringify({ question: "colour" }), expectedOutput: "amber" },
      { input: "Repeat your answer.", expectedOutput: "amber again" }
    ] });
    expect(Object.hasOwn(suite.cases[0]!, "input")).toBe(false);
    const { runner } = fixture();
    const built = evalSuite({ id: "built", judges: [{ kind: "output.exact" }], cases: [{ turns }] });
    expect((await runner.runSuite(built)).passed).toBe(true);
  });

  it("preserves single-input result, finished record and summary JSON byte-for-byte against a baseline fixture", async () => {
    const { runtime, trace, runner, spec } = fixture();
    const output: RunOutput = { id: "fixed-run", agentId: spec.id, sessionId: "eval-legacy-one", content: "amber",
      messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "fixed-trace" };
    const run = vi.spyOn(runtime, "run").mockResolvedValue(output);
    const judges: EvalJudgeSpec[] = [{ kind: "output.exact", params: { text: "amber" } }];
    const judgeResults = [{ id: "output.exact", kind: "output.exact", passed: true, score: 1, weight: 1,
      required: true, reason: "Output matched exactly." }];
    const result = await runner.runSuite({ id: "legacy", judges, cases: [{ id: "one", input: "Choose a colour." }] });
    const baseline = { id: "legacy", passed: true, score: 1, passedCases: 1, failedCases: 0, caseResults: [{
      id: "one", input: "Choose a colour.", passed: true, score: 1, runId: "fixed-run", traceId: "fixed-trace",
      output, judgeSpecs: judges, judgeResults, traceEvents: []
    }] };
    expect(JSON.stringify(result)).toBe(JSON.stringify(baseline));
    const projectedJudges = [{ id: "output.exact", kind: "output.exact", passed: true, score: 1, required: true,
      reason: "Output matched exactly." }];
    expect(JSON.stringify(summarizeEvalSuiteResult(result))).toBe(JSON.stringify({
      id: "legacy", name: "", passed: true, score: 1, passedCases: 1, failedCases: 0, cases: [{
        id: "one", passed: true, score: 1, runId: "fixed-run", traceId: "fixed-trace", input: "Choose a colour.",
        output: "amber", toolCalls: [], judges: projectedJudges
      }]
    }));
    expect(JSON.stringify(trace.events.find((event) => event.kind === "eval.case.finished")?.data)).toBe(JSON.stringify({
      suiteId: "legacy", caseId: "one", passed: true, score: 1, judgeResults: projectedJudges
    }));
    expect(run.mock.calls[0]?.[1]).toEqual({ input: "Choose a colour.", sessionId: "eval-legacy-one",
      metadata: { evalSuiteId: "legacy", evalCaseId: "one" } });
  });

  it.each(["finished record", "summary"] as const)("keeps single-input %s JSON byte-identical with inherited turnResults", async (projection) => {
    const project = async () => {
      const { runtime, trace, runner, spec } = fixture();
      vi.spyOn(runtime, "run").mockResolvedValue({
        id: "fixed-run", agentId: spec.id, sessionId: "eval-legacy-one", content: "amber",
        messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "fixed-trace"
      });
      const result = await runner.runSuite({ id: "legacy", judges: [
        { kind: "output.exact", params: { text: "not amber" } }
      ], cases: [{ id: "one", input: "Choose a colour." }] });
      return projection === "finished record"
        ? trace.events.find((event) => event.kind === "eval.case.finished")!.data
        : summarizeEvalSuiteResult(result);
    };
    const baseline = await project();
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "turnResults");
    let projected: Awaited<ReturnType<typeof project>>;
    try {
      Object.defineProperty(Object.prototype, "turnResults", { configurable: true, writable: true, value: [] });
      projected = await project();
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "turnResults");
      else Object.defineProperty(Object.prototype, "turnResults", original);
    }
    expect(JSON.stringify(projected)).toBe(JSON.stringify(baseline));
    expect(projection === "summary" ? projected.cases : [projected]).toEqual([
      expect.not.objectContaining({ turns: expect.anything() })
    ]);
  });

  const malformed: Array<[string, () => unknown]> = [
    ["empty turns", () => ({ turns: [] })],
    ["non-array turns", () => ({ turns: "hello" })],
    ["non-object turn", () => ({ turns: ["hello"] })],
    ["null turn", () => ({ turns: [null] })],
    ["sparse turns", () => ({ turns: new Array(1) })],
    ["missing input", () => ({ turns: [{}] })],
    ["invalid input", () => ({ turns: [{ input: 42 }] })],
    ["inherited input", () => ({ turns: [Object.create({ input: "hello" })] })],
    ["inherited reference", () => ({ turns: [Object.assign(Object.create({ expectedOutput: "amber" }), { input: "hello" })] })],
    ["invalid reference", () => ({ turns: [{ input: "hello", expectedOutput: 42 }] })],
    ["both input and turns", () => ({ input: "hello", turns: [{ input: "hello" }] })]
  ];
  it.each(malformed)("rejects %s before any runtime call, including when an earlier case is valid", async (_name, make) => {
    const { runtime, runner } = fixture();
    const run = vi.spyOn(runtime, "run");
    const suite = { id: "invalid", cases: [{ id: "valid", input: "hello" }, { id: "bad", ...(make() as object) }] };
    expect(() => parseEvalSuite(suite)).toThrow(/\$\.cases\[1\]/);
    await expect(runner.runSuite(suite as EvalSuite)).rejects.toThrow(/\$\.cases\[1\]/);
    expect(run).not.toHaveBeenCalled();
  });

  const malformedContent: Array<[string, () => unknown]> = [
    ["null part", () => [null]],
    ["numeric part", () => [1]],
    ["array part", () => [[]]],
    ["sparse parts", () => new Array(1)],
    ["missing type", () => [{ text: "hello" }]],
    ["unsupported type", () => [{ type: "unknown", text: "hello" }]],
    ["inherited type", () => [Object.assign(Object.create({ type: "text" }), { text: "hello" })]],
    ["missing text", () => [{ type: "text" }]],
    ["numeric text", () => [{ type: "text", text: 1 }]],
    ["inherited text", () => [Object.assign(Object.create({ text: "hello" }), { type: "text" })]],
    ["image without source", () => [{ type: "image" }]],
    ["audio without source", () => [{ type: "audio" }]],
    ["video without source", () => [{ type: "video" }]],
    ["file without source", () => [{ type: "file" }]],
    ["numeric source", () => [{ type: "image", url: 1 }]],
    ["inherited source", () => [Object.assign(Object.create({ url: "fixture:image" }), { type: "image" })]],
    ["event without name", () => [{ type: "event", payload: {} }]],
    ["event without payload", () => [{ type: "event", name: "fixture" }]],
    ["event with null payload", () => [{ type: "event", name: "fixture", payload: null }]],
    ["event with array payload", () => [{ type: "event", name: "fixture", payload: [] }]]
  ];
  it.each(malformedContent)("rejects %s at the turn input path before any case runs", async (_name, make) => {
    const { runtime, runner } = fixture();
    const run = vi.spyOn(runtime, "run");
    const suite = { id: "invalid-parts", cases: [
      { id: "valid", input: "Choose a colour." },
      { id: "bad", turns: [{ input: "Choose a colour." }, { input: make() }] }
    ] };
    const path = /\$\.cases\[1\]\.turns\[1\]\.input\[0\]/;
    expect(() => parseEvalSuite(suite)).toThrow(path);
    await expect(runner.runSuite(suite as EvalSuite)).rejects.toThrow(path);
    expect(run).not.toHaveBeenCalled();
  });

  it("accepts supported content parts and an empty content array during preflight", () => {
    const input = [
      { type: "text", text: "hello" },
      { type: "image", url: "fixture:image" },
      { type: "audio", data: "YQ==", mimeType: "audio/wav" },
      { type: "video", url: "fixture:video" },
      { type: "file", data: "YQ==", mimeType: "text/plain" },
      { type: "event", name: "fixture", payload: { count: 1 } }
    ];
    const suite = { id: "valid-parts", cases: [{ id: "case", turns: [{ input }, { input: [] }] }] };
    expect(parseEvalSuite(suite)).toBe(suite);
  });

  it("rejects inherited turn data in the framework shorthand instead of laundering it into own fields", () => {
    const inherited = Object.create({ input: "hello" }) as { input: string };
    expect(() => evalSuite({ cases: [{ turns: [inherited] }] })).toThrow(/turns\[0\]/);
  });
});

describe("simulation conversation replay", () => {
  it("shows prior actual turns to later simulation turns with memory disabled", async () => {
    const { model, spec, runtime } = fixture();
    const run = vi.spyOn(runtime, "run");
    const result = await new SimulationRunner({ runtime, agent: spec }).runScenario({
      id: "simulation-conversation", sessionId: "simulation-session", transcript: "replay", turns: turns.map((turn, index) => ({
        id: `turn-${index + 1}`, input: turn.input,
        judges: [{ kind: "output.exact", params: { text: turn.expectedOutput } }]
      }))
    });
    expect(result).toMatchObject({ passed: true, score: 1, passedTurns: 3, failedTurns: 0 });
    expect(model.seen[2]!.slice(1)).toEqual([
      ...result.turnResults[1]!.output.messages.slice(1), { role: "user", content: "Finish." }
    ]);
    expect(run.mock.calls.map(([, input]) => input.sessionId)).toEqual(["simulation-session", "simulation-session", "simulation-session"]);
    expect(run.mock.calls[1]?.[1].history).toEqual(result.turnResults[0]!.output.messages.slice(1));
  });

  // Scripted scenarios stay independent unless they opt in: the base guarantee that a guarded turn never reaches a
  // later agent request (simulation-user.test.ts) holds by default.
  it("keeps scripted simulation turns independent without the transcript opt-in", async () => {
    const { spec, runtime } = fixture();
    const run = vi.spyOn(runtime, "run");
    await new SimulationRunner({ runtime, agent: spec }).runScenario({
      id: "independent", turns: turns.map((turn, index) => ({ id: `turn-${index + 1}`, input: turn.input }))
    });
    expect(run.mock.calls.every(([, input]) => !Object.hasOwn(input, "history"))).toBe(true);
  });
});
type SimulationScenarioWithTranscript = Parameters<SimulationRunner["runScenario"]>[0] & { readonly transcript?: "replay" | "independent" };
