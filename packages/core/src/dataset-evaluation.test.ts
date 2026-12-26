import { beforeEach, describe, expect, it } from "vitest";
import { deterministicStringSimilarityScorer } from "./model-graded-evaluator.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type * as DatasetEvaluationModule from "./dataset-evaluation.js";
import type { DatasetEvaluationRow, DatasetEvaluator, DatasetExample, EvaluationTarget } from "./dataset-evaluation.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let mod: typeof DatasetEvaluationModule;
beforeEach(async () => {
  mod ??= await import("./dataset-evaluation.js");
});

const EXAMPLES: DatasetExample[] = [
  { id: "a", inputs: { question: "2+2" }, referenceOutputs: { answer: "4" }, metadata: { owner: "secret-team" } },
  { id: "b", inputs: { question: "3+3" }, referenceOutputs: { answer: "6" }, metadata: { owner: "secret-team" } },
  { inputs: { question: "5+5" }, referenceOutputs: { answer: "10" } }
];

const ANSWERS: Record<string, string> = { "2+2": "4", "3+3": "7", "5+5": "10" };
const target: EvaluationTarget = (inputs) => ({ answer: ANSWERS[String(inputs.question)] ?? "?" });

const exact: DatasetEvaluator = (run) => ({
  key: "exact",
  score: run.outputs.answer === run.referenceOutputs?.answer ? 1 : 0,
  value: run.outputs.answer === run.referenceOutputs?.answer
});

function provider(replies: Array<string | Error>): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let next = 0;
  return {
    requests,
    provider: {
      id: "scripted-judge",
      supports: ["text"],
      generate: async (request: ModelRequest): Promise<ModelResponse> => {
        requests.push(request);
        const reply = replies[next++] ?? '{"reasoning":"default","score":true}';
        if (reply instanceof Error) throw reply;
        return { content: reply };
      }
    }
  };
}

function promptOf(request: ModelRequest): string {
  const message = request.messages[0]!;
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

describe("evaluateDataset", () => {
  it("runs the target on every example and returns rows in dataset order", async () => {
    const delays: Record<string, number> = { a: 30, b: 1, "example-2": 10 };
    const slow: EvaluationTarget = async (inputs, context) => {
      await new Promise((resolve) => setTimeout(resolve, delays[context.exampleId] ?? 0));
      return target(inputs, context);
    };
    const result = await mod.evaluateDataset(slow, { data: EXAMPLES, experimentPrefix: "math" });
    expect(result.protocol).toBe(mod.OMEGA_DATASET_EXPERIMENT_PROTOCOL);
    expect(result.experimentName.startsWith("math-")).toBe(true);
    expect(result.rows.map((row) => row.exampleId)).toEqual(["a", "b", "example-2"]);
    expect(result.rows.map((row) => row.outputs)).toEqual([{ answer: "4" }, { answer: "7" }, { answer: "10" }]);
    expect(result.rows[0]).toMatchObject({ repetition: 0, inputs: { question: "2+2" }, referenceOutputs: { answer: "4" }, errors: [], scores: [] });
    expect(result.stats).toEqual({ examples: 3, runs: 3, targetErrors: 0, evaluatorErrors: 0 });
    const wrapped = await mod.evaluateDataset(() => "plain text", { data: [EXAMPLES[0]!] });
    expect(wrapped.rows[0]!.outputs).toEqual({ output: "plain text" });
    const hidden = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!], evaluators: [exact], includeOutputs: false });
    expect(hidden.rows[0]!.outputs).toBeUndefined();
    expect(hidden.rows[0]!.scores).toHaveLength(1);
  });

  it("each evaluator gets inputs, outputs and reference outputs and its scores land on the row", async () => {
    const seen: JsonObject[] = [];
    const spy: DatasetEvaluator = (run) => {
      seen.push({ inputs: run.inputs, outputs: run.outputs, reference: run.referenceOutputs ?? null, id: run.example.id });
      return { key: "spy", value: "seen", comment: "ok" };
    };
    const result = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!, EXAMPLES[1]!], evaluators: [exact, spy] });
    expect(seen).toEqual([
      { inputs: { question: "2+2" }, outputs: { answer: "4" }, reference: { answer: "4" }, id: "a" },
      { inputs: { question: "3+3" }, outputs: { answer: "7" }, reference: { answer: "6" }, id: "b" }
    ]);
    expect(result.rows[0]!.scores).toEqual([{ key: "exact", score: 1, value: true }, { key: "spy", value: "seen", comment: "ok" }]);
    expect(result.rows[1]!.scores[0]).toEqual({ key: "exact", score: 0, value: false });
  });

  it("an evaluator may return several scores and each key is aggregated", async () => {
    const many: DatasetEvaluator = (run) => [
      { key: "length", score: String(run.outputs.answer).length },
      { key: "even", value: Number(run.outputs.answer) % 2 === 0 }
    ];
    const result = await mod.evaluateDataset(target, { data: EXAMPLES, evaluators: [many, exact] });
    expect(result.rows[2]!.scores.map((score) => score.key)).toEqual(["length", "even", "exact"]);
    expect(result.aggregates.length).toEqual({ count: 3, meanScore: (1 + 1 + 2) / 3, trueRate: null });
    expect(result.aggregates.even).toEqual({ count: 3, meanScore: null, trueRate: 2 / 3 });
    expect(result.aggregates.exact).toEqual({ count: 3, meanScore: 2 / 3, trueRate: 2 / 3 });
    const tooMany: DatasetEvaluator = () => Array.from({ length: 21 }, (_, i) => ({ key: `k${i}`, score: 1 }));
    const refused = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!], evaluators: [tooMany] });
    expect(refused.rows[0]!.errors).toEqual([{ stage: "evaluator", code: "invalid_score", evaluator: 0 }]);
  });

  it("summary evaluators see every row and their scores land on the summary", async () => {
    let seenRows = 0;
    const accuracy = (rows: readonly DatasetEvaluationRow[]) => {
      seenRows = rows.length;
      const right = rows.filter((row) => row.scores.some((score) => score.key === "exact" && score.score === 1)).length;
      return { key: "accuracy", score: right / rows.length };
    };
    const broken = () => { throw new Error("summary secret detail"); };
    const result = await mod.evaluateDataset(target, { data: EXAMPLES, evaluators: [exact], summaryEvaluators: [accuracy, broken] });
    expect(seenRows).toBe(3);
    expect(result.summary).toEqual([{ key: "accuracy", score: 2 / 3 }]);
    expect(result.summaryErrors).toEqual([{ code: "evaluator_failed", evaluator: 1 }]);
    expect(JSON.stringify(result)).not.toContain("summary secret detail");
  });

  it("numRepetitions runs each example that many times and maxConcurrency caps runs in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const calls: string[] = [];
    const counting: EvaluationTarget = async (inputs, context) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      calls.push(`${context.exampleId}#${context.repetition}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return target(inputs, context);
    };
    const result = await mod.evaluateDataset(counting, { data: EXAMPLES, numRepetitions: 3, maxConcurrency: 2 });
    expect(calls).toHaveLength(9);
    expect(peak).toBe(2);
    expect(result.rows.map((row) => `${row.exampleId}#${row.repetition}`)).toEqual(
      ["a#0", "a#1", "a#2", "b#0", "b#1", "b#2", "example-2#0", "example-2#1", "example-2#2"]
    );
    expect(result.stats).toMatchObject({ examples: 3, runs: 9 });
  });

  it("a throwing target or evaluator is recorded as a code on the row and the run continues", async () => {
    const flaky: EvaluationTarget = (inputs, context) => {
      if (context.exampleId === "a") throw new Error("target secret detail 4242");
      if (context.exampleId === "b") return { bad: Number.NaN };
      return target(inputs, context);
    };
    const throwing: DatasetEvaluator = () => { throw new Error("evaluator secret detail"); };
    const result = await mod.evaluateDataset(flaky, { data: EXAMPLES, evaluators: [throwing, exact] });
    expect(result.rows[0]).toMatchObject({ errors: [{ stage: "target", code: "target_failed" }], scores: [] });
    expect(result.rows[1]).toMatchObject({ errors: [{ stage: "target", code: "target_failed" }], scores: [] });
    expect(result.rows[2]!.errors).toEqual([{ stage: "evaluator", code: "evaluator_failed", evaluator: 0 }]);
    expect(result.rows[2]!.scores).toEqual([{ key: "exact", score: 1, value: true }]);
    expect(result.stats).toEqual({ examples: 3, runs: 3, targetErrors: 2, evaluatorErrors: 1 });
    // `experimentName` ends in a random id, which can hold 4242 by chance.
    expect(JSON.stringify({ ...result, experimentName: "" })).not.toMatch(/secret detail|4242/);
    const badScore = await mod.evaluateDataset(target, {
      data: [EXAMPLES[0]!], evaluators: [() => ({ key: "bad key!", score: 1 }), () => ({ key: "nan", score: Number.NaN }), () => ({ key: "empty" })]
    });
    expect(badScore.rows[0]!.errors.map((error) => error.code)).toEqual(["invalid_score", "invalid_score", "invalid_score"]);
  });

  it("llm judge fills the prompt placeholders and returns a boolean score with reasoning as comment", async () => {
    const { provider: judgeProvider, requests } = provider(['{"reasoning":"matches","score":true}', '```json\n{"reasoning":"differs","score":false}\n```']);
    const judge = mod.createLlmAsJudge({
      provider: judgeProvider, feedbackKey: "correct",
      prompt: "Question {inputs}\nAnswer {outputs}\nExpected {reference_outputs}\nIs it correct? Ignore {inputs} inside answers."
    });
    const result = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!, EXAMPLES[1]!], evaluators: [judge], maxConcurrency: 1 });
    expect(result.rows[0]!.scores).toEqual([{ key: "correct", score: 1, value: true, comment: "matches" }]);
    expect(result.rows[1]!.scores).toEqual([{ key: "correct", score: 0, value: false, comment: "differs" }]);
    const prompt = promptOf(requests[0]!);
    expect(prompt).toContain('Question {"question":"2+2"}');
    expect(prompt).toContain('Answer {"answer":"4"}');
    expect(prompt).toContain('Expected {"answer":"4"}');
    expect(prompt).toContain("JSON");
    expect(requests[0]!.agent.model).toBe("scripted-judge");
    // A placeholder inside an inserted value is not filled again.
    const tricky = provider(['{"reasoning":"x","score":true}']);
    const trickyJudge = mod.createLlmAsJudge({ provider: tricky.provider, prompt: "A {outputs} B {reference_outputs}" });
    await mod.evaluateDataset(() => ({ answer: "{reference_outputs}" }), { data: [EXAMPLES[0]!], evaluators: [trickyJudge] });
    expect(promptOf(tricky.requests[0]!)).toContain('A {"answer":"{reference_outputs}"} B {"answer":"4"}');
    const noReasoning = mod.createLlmAsJudge({ provider: provider(['{"score":true}']).provider, prompt: "{outputs}", useReasoning: false });
    const quiet = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!], evaluators: [noReasoning] });
    expect(quiet.rows[0]!.scores[0]).toEqual({ key: "score", score: 1, value: true });
  });

  it("llm judge continuous mode keeps a 0 to 1 score and choices refuses any other value", async () => {
    const continuous = mod.createLlmAsJudge({
      provider: provider(['{"reasoning":"close","score":0.75}', '{"reasoning":"bad","score":1.5}', '{"reasoning":"bad","score":true}']).provider,
      prompt: "{outputs}", continuous: true
    });
    const result = await mod.evaluateDataset(target, { data: EXAMPLES, evaluators: [continuous], maxConcurrency: 1 });
    expect(result.rows[0]!.scores).toEqual([{ key: "score", score: 0.75, comment: "close" }]);
    expect(result.rows[1]!.errors).toEqual([{ stage: "evaluator", code: "invalid_judge_reply", evaluator: 0 }]);
    expect(result.rows[2]!.errors).toEqual([{ stage: "evaluator", code: "invalid_judge_reply", evaluator: 0 }]);
    const choice = mod.createLlmAsJudge({
      provider: provider(['{"reasoning":"r","score":2}', '{"reasoning":"r","score":3}']).provider, prompt: "{outputs}", choices: [1, 2, 5]
    });
    const picked = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!, EXAMPLES[1]!], evaluators: [choice], maxConcurrency: 1 });
    expect(picked.rows[0]!.scores[0]).toMatchObject({ score: 2 });
    expect(picked.rows[1]!.errors[0]).toMatchObject({ code: "invalid_judge_reply" });
  });

  it("llm judge over-cap or non-JSON reply records invalid_judge_reply with no payload", async () => {
    const long = `{"reasoning":"${"x".repeat(200)}","score":true}`;
    const judge = mod.createLlmAsJudge({ provider: provider([long, "not json at all secret-reply", '{"reasoning":"r"}', '["score"]']).provider, prompt: "{outputs}", maxReplyChars: 100 });
    const result = await mod.evaluateDataset(target, { data: EXAMPLES.concat([{ id: "d", inputs: { question: "5+5" } }]), evaluators: [judge], maxConcurrency: 1 });
    expect(result.rows.map((row) => row.errors)).toEqual([
      [{ stage: "evaluator", code: "invalid_judge_reply", evaluator: 0 }],
      [{ stage: "evaluator", code: "invalid_judge_reply", evaluator: 0 }],
      [{ stage: "evaluator", code: "invalid_judge_reply", evaluator: 0 }],
      [{ stage: "evaluator", code: "invalid_judge_reply", evaluator: 0 }]
    ]);
    expect(JSON.stringify(result)).not.toContain("secret-reply");
    const huge = mod.createLlmAsJudge({ provider: provider([]).provider, prompt: "{outputs}", maxFieldChars: 5 });
    const tooLarge = await mod.evaluateDataset(() => ({ answer: "a long answer" }), { data: [EXAMPLES[0]!], evaluators: [huge] });
    expect(tooLarge.rows[0]!.errors).toEqual([{ stage: "evaluator", code: "too_large", evaluator: 0 }]);
    const failing = mod.createLlmAsJudge({ provider: provider([new Error("provider secret")]).provider, prompt: "{outputs}" });
    const failed = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!], evaluators: [failing] });
    expect(failed.rows[0]!.errors).toEqual([{ stage: "evaluator", code: "model_failed", evaluator: 0 }]);
    expect(JSON.stringify(failed)).not.toContain("provider secret");
  });

  it("llm judge stops at maxCalls with max_calls", async () => {
    const { provider: judgeProvider, requests } = provider([]);
    const judge = mod.createLlmAsJudge({ provider: judgeProvider, prompt: "{outputs}", maxCalls: 2 });
    const result = await mod.evaluateDataset(target, { data: EXAMPLES, evaluators: [judge], maxConcurrency: 1 });
    expect(requests).toHaveLength(2);
    expect(result.rows[2]!.errors).toEqual([{ stage: "evaluator", code: "max_calls", evaluator: 0 }]);
    expect(result.rows[0]!.errors).toEqual([]);
  });

  it("llm judge never sends example metadata", async () => {
    const { provider: judgeProvider, requests } = provider([]);
    const judge = mod.createLlmAsJudge({ provider: judgeProvider, prompt: "{inputs} {outputs} {reference_outputs}" });
    await mod.evaluateDataset(target, { data: [EXAMPLES[0]!], evaluators: [judge] });
    expect(JSON.stringify(requests[0])).not.toContain("secret-team");
    expect(JSON.stringify(requests[0])).not.toContain("metadata");
  });

  it("scorerEvaluator wraps an existing ModelGradedEvaluatorScorer", async () => {
    const similarity = mod.scorerEvaluator("similarity", deterministicStringSimilarityScorer, { outputKey: "answer", referenceKey: "answer" });
    const result = await mod.evaluateDataset(target, { data: EXAMPLES, evaluators: [similarity] });
    expect(result.rows[0]!.scores).toEqual([{ key: "similarity", score: 1 }]);
    expect(result.rows[1]!.scores[0]!.score).toBeLessThan(1);
    const missing = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!], evaluators: [mod.scorerEvaluator("similarity", deterministicStringSimilarityScorer)] });
    expect(missing.rows[0]!.errors).toEqual([{ stage: "evaluator", code: "invalid_score", evaluator: 0 }]);
  });

  it("datasetExamplesFromWeakTaskRows maps rowId, taskInput and correction", () => {
    const rows = [{ rowId: "row-1", taskInput: "What is 2+2?", correction: "4" }] as unknown as Parameters<typeof mod.datasetExamplesFromWeakTaskRows>[0];
    expect(mod.datasetExamplesFromWeakTaskRows(rows)).toEqual([{ id: "row-1", inputs: { question: "What is 2+2?" }, referenceOutputs: { answer: "4" } }]);
  });

  it("an aborted signal rejects with aborted and starts no further call", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const counting: EvaluationTarget = (inputs, context) => { calls += 1; return target(inputs, context); };
    await expect(mod.evaluateDataset(counting, { data: EXAMPLES, signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(calls).toBe(0);
    const mid = new AbortController();
    let started = 0;
    const stopping: EvaluationTarget = async (inputs, context) => {
      started += 1;
      if (started === 1) mid.abort();
      return target(inputs, context);
    };
    const error = await mod.evaluateDataset(stopping, { data: EXAMPLES, maxConcurrency: 1, signal: mid.signal, evaluators: [exact] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(mod.DatasetEvaluationError);
    expect(error).toMatchObject({ code: "aborted" });
    expect(started).toBe(1);
    const hanging = mod.evaluateDataset(() => new Promise<never>(() => {}), { data: [EXAMPLES[0]!], signal: AbortSignal.timeout(20) });
    await expect(hanging).rejects.toMatchObject({ code: "aborted" });
  });

  it("refuses an empty or over-cap dataset, a bad score key and a non-boolean option", async () => {
    await expect(mod.evaluateDataset(target, { data: [] })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: Array.from({ length: 10_001 }, () => EXAMPLES[0]!) })).rejects.toMatchObject({ code: "too_large" });
    await expect(mod.evaluateDataset(target, { data: EXAMPLES, includeOutputs: "false" as unknown as boolean })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: EXAMPLES, maxConcurrency: 0 })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: EXAMPLES, maxConcurrency: 33 })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: EXAMPLES, numRepetitions: 11 })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: EXAMPLES, experimentPrefix: "bad prefix" })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: EXAMPLES, evaluators: Array.from({ length: 33 }, () => exact) })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: [{ id: "x".repeat(201), inputs: {} }] })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: [{ inputs: "text" as unknown as JsonObject }] })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset("nope" as unknown as EvaluationTarget, { data: EXAMPLES })).rejects.toMatchObject({ code: "invalid_option" });
    expect(() => mod.createLlmAsJudge({ provider: provider([]).provider, prompt: "no placeholders" })).toThrow(mod.DatasetEvaluationError);
    expect(() => mod.createLlmAsJudge({ provider: provider([]).provider, prompt: "{outputs}", continuous: "yes" as unknown as boolean })).toThrow(mod.DatasetEvaluationError);
    expect(() => mod.createLlmAsJudge({ provider: provider([]).provider, prompt: "{outputs}", useReasoning: 1 as unknown as boolean })).toThrow(mod.DatasetEvaluationError);
  });

  it("ignores options inherited from an Object.create base", async () => {
    const inherited = Object.create({ data: EXAMPLES }) as { data: DatasetExample[] };
    await expect(mod.evaluateDataset(target, inherited)).rejects.toMatchObject({ code: "invalid_option" });
    const options = Object.assign(Object.create({ evaluators: [exact], numRepetitions: 5, includeOutputs: false }) as { data: DatasetExample[] }, { data: [EXAMPLES[0]!] });
    const result = await mod.evaluateDataset(target, options);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.scores).toEqual([]);
    expect(result.rows[0]!.outputs).toEqual({ answer: "4" });
    const example = Object.assign(Object.create({ referenceOutputs: { answer: "attacker" } }) as DatasetExample, { id: "own", inputs: { question: "2+2" } });
    const second = await mod.evaluateDataset(target, { data: [example], evaluators: [exact] });
    expect(second.rows[0]!.referenceOutputs).toBeUndefined();
    const judgeOptions = Object.create({ provider: provider([]).provider, prompt: "{outputs}" }) as Parameters<typeof mod.createLlmAsJudge>[0];
    expect(() => mod.createLlmAsJudge(judgeOptions)).toThrow(mod.DatasetEvaluationError);
  });

  it("an abort during a concurrent run starts no queued target call", async () => {
    const controller = new AbortController();
    let started = 0;
    const stopping: EvaluationTarget = async (inputs, context) => {
      started += 1;
      if (started === 1) controller.abort();
      return target(inputs, context);
    };
    const error = await mod.evaluateDataset(stopping, { data: EXAMPLES, maxConcurrency: 2, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "aborted" });
    expect(started).toBe(1);
  });

  it("refuses example fields that are not JSON at every depth", async () => {
    await expect(mod.evaluateDataset(target, { data: [{ inputs: { when: new Date(0) } as unknown as JsonObject }] })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: [{ inputs: { question: "2+2" }, referenceOutputs: { nested: { map: new Map() } } as unknown as JsonObject }] }))
      .rejects.toMatchObject({ code: "invalid_option" });
    await expect(mod.evaluateDataset(target, { data: [{ inputs: { question: "2+2" }, metadata: { nested: { bad: Number.NaN } } }] })).rejects.toMatchObject({ code: "invalid_option" });
  });

  it("llm judge skips a Proxy reply part without reading it", async () => {
    let reads = 0;
    const part = new Proxy({ type: "text", text: "{\"score\":true}" }, {
      getOwnPropertyDescriptor(source, key) { reads += 1; return Reflect.getOwnPropertyDescriptor(source, key); }
    });
    const proxyProvider: ModelProvider = {
      id: "proxy-judge",
      supports: ["text"],
      generate: async () => ({ content: [part, { type: "text", text: "{\"score\":false}" }] }) as unknown as ModelResponse
    };
    const judge = mod.createLlmAsJudge({ provider: proxyProvider, prompt: "{outputs}" });
    const result = await mod.evaluateDataset(target, { data: [EXAMPLES[0]!], evaluators: [judge] });
    expect(reads).toBe(0);
    expect(result.rows[0]!.scores).toEqual([{ key: "score", score: 0, value: false }]);
  });
});
