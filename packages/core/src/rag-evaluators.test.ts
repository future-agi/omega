import { describe, expect, it, vi } from "vitest";
import { OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, type OmegaWeakTaskDatasetRow } from "./learning-dataset.js";
import { runModelGradedEval } from "./model-graded-evaluator.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Each test loads the module itself, so a missing module fails every test by name.
const load = () => import("./rag-evaluators.js");

type Reply = string | ModelResponse | Error;

/** A provider that answers from a script, in order, and records each request it was sent. */
function scripted(replies: readonly Reply[]) {
  const requests: ModelRequest[] = [];
  let next = 0;
  const generate = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
    requests.push(request);
    const reply = replies[next++];
    if (reply === undefined) throw new Error("script exhausted");
    if (reply instanceof Error) throw reply;
    return typeof reply === "string" ? { content: reply } : reply;
  });
  const provider: ModelProvider = { id: "judge-fixture", supports: ["text"], generate };
  return { provider, requests, generate };
}

const promptOf = (request: ModelRequest): string => {
  const content = request.messages[0]?.content;
  return typeof content === "string" ? content : "";
};

const CONTEXTS = ["Paris is the capital of France.", "France borders Spain.", "The Seine flows through Paris."];

async function failure(work: Promise<unknown>): Promise<{ name: string; code: unknown; message: string; hasCause: boolean }> {
  const { RagEvaluatorError } = await load();
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(RagEvaluatorError);
    const typed = error as InstanceType<typeof RagEvaluatorError>;
    return { name: typed.name, code: typed.code, message: typed.message, hasCause: "cause" in typed };
  }
  throw new Error("expected a rejection");
}

describe("evaluateFaithfulness", () => {
  it("scores supported claims over claims, with per-claim verdicts and the supporting context", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider, generate } = scripted([
      { content: '{"claims":["Paris is in France","Paris has the Seine","Paris has 90 million people"]}', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } },
      { content: '{"verdicts":[{"claim":0,"supported":true,"context":0},{"claim":1,"supported":true,"context":2},{"claim":2,"supported":false,"context":null}]}', usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 } }
    ]);
    const result = await evaluateFaithfulness({ answer: "Paris is in France, on the Seine, with 90 million people.", contexts: CONTEXTS, provider });
    expect(result.score).toBeCloseTo(2 / 3, 12);
    expect(result.calls).toBe(2);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 10, totalTokens: 40 });
    expect(result.details.claims).toEqual([
      { claim: "Paris is in France", supported: true, contextIndex: 0 },
      { claim: "Paris has the Seine", supported: true, contextIndex: 2 },
      { claim: "Paris has 90 million people", supported: false, contextIndex: null }
    ]);
    expect(result.details.truncated).toBe(false);
  });

  it("sends the contexts and claims to the judge and uses the provider id as the default model", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider, requests } = scripted(['{"claims":["a claim"]}', '{"verdicts":[{"claim":0,"supported":true,"context":1}]}']);
    await evaluateFaithfulness({ answer: "an answer", contexts: CONTEXTS, provider });
    expect(requests[0]?.agent.model).toBe("judge-fixture");
    expect(promptOf(requests[0]!)).toContain("an answer");
    expect(promptOf(requests[1]!)).toContain("a claim");
    expect(promptOf(requests[1]!)).toContain("France borders Spain.");
  });

  it("accepts a judge reply wrapped in a code fence", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider } = scripted(['```json\n{"claims":["x"]}\n```', '```\n{"verdicts":[{"claim":0,"supported":true,"context":0}]}\n```']);
    expect((await evaluateFaithfulness({ answer: "x", contexts: CONTEXTS, provider })).score).toBe(1);
  });

  it("rejects malformed judge JSON with a typed error that carries no answer or context text", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider } = scripted(["not json at all"]);
    const error = await failure(evaluateFaithfulness({ answer: "TOP-SECRET-ANSWER", contexts: ["TOP-SECRET-CONTEXT"], provider }));
    expect(error.code).toBe("invalid_judge_reply");
    expect(error.name).toBe("RagEvaluatorError");
    expect(error.message).not.toContain("TOP-SECRET");
    expect(error.message).not.toContain("not json");
    expect(error.hasCause).toBe(false);
  });

  it("rejects verdicts that do not cover each claim exactly once", async () => {
    const { evaluateFaithfulness } = await load();
    for (const verdicts of ['[{"claim":0,"supported":true,"context":0}]', '[{"claim":0,"supported":true,"context":0},{"claim":0,"supported":true,"context":0}]', '[{"claim":0,"supported":true,"context":9},{"claim":1,"supported":false,"context":null}]']) {
      const { provider } = scripted(['{"claims":["a","b"]}', `{"verdicts":${verdicts}}`]);
      expect((await failure(evaluateFaithfulness({ answer: "a b", contexts: CONTEXTS, provider }))).code).toBe("invalid_judge_reply");
    }
  });

  it("caps the claims it judges and says so", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider, requests } = scripted([
      '{"claims":["c0","c1","c2","c3"]}',
      '{"verdicts":[{"claim":0,"supported":true,"context":0},{"claim":1,"supported":false,"context":null}]}'
    ]);
    const result = await evaluateFaithfulness({ answer: "long", contexts: CONTEXTS, provider, maxClaims: 2 });
    expect(result.details.claims.map((claim) => claim.claim)).toEqual(["c0", "c1"]);
    expect(result.details.truncated).toBe(true);
    expect(result.score).toBe(0.5);
    expect(promptOf(requests[1]!)).not.toContain("c2");
  });

  it("stops at maxCalls before the call that would exceed it", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider, generate } = scripted(['{"claims":["a"]}', '{"verdicts":[{"claim":0,"supported":true,"context":0}]}']);
    const error = await failure(evaluateFaithfulness({ answer: "a", contexts: CONTEXTS, provider, maxCalls: 1 }));
    expect(error.code).toBe("max_calls_exceeded");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rejects a reply longer than maxReplyChars without parsing it", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider } = scripted([`{"claims":["${"x".repeat(200)}"]}`]);
    expect((await failure(evaluateFaithfulness({ answer: "a", contexts: CONTEXTS, provider, maxReplyChars: 100 }))).code).toBe("invalid_judge_reply");
  });

  it("scores an answer with no claims as 0 without a second call", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider, generate } = scripted(['{"claims":[]}']);
    const result = await evaluateFaithfulness({ answer: "Hmm.", contexts: CONTEXTS, provider });
    expect(result.score).toBe(0);
    expect(result.calls).toBe(1);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rejects empty input before any call", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider, generate } = scripted([]);
    expect((await failure(evaluateFaithfulness({ answer: "  ", contexts: CONTEXTS, provider }))).code).toBe("invalid_input");
    expect((await failure(evaluateFaithfulness({ answer: "a", contexts: [], provider }))).code).toBe("invalid_input");
    expect((await failure(evaluateFaithfulness({ answer: "a", contexts: [""], provider }))).code).toBe("invalid_input");
    expect(generate).not.toHaveBeenCalled();
  });

  it("wraps a provider failure without its message, and without a cause", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider } = scripted([new Error("upstream echoed TOP-SECRET-ANSWER")]);
    const error = await failure(evaluateFaithfulness({ answer: "TOP-SECRET-ANSWER", contexts: CONTEXTS, provider }));
    expect(error.code).toBe("model_failed");
    expect(error.message).not.toContain("TOP-SECRET");
    expect(error.hasCause).toBe(false);
  });
});

describe("evaluateAnswerRelevancy", () => {
  const vectors: Record<string, number[]> = {
    "What is the capital of France?": [1, 0],
    "Which city is France's capital?": [1, 0],
    "What river is in Paris?": [0, 1],
    "Where is Paris?": [1, 1]
  };
  const embedder = vi.fn(async (texts: readonly string[]) => texts.map((text) => vectors[text] ?? [0, 0]));

  it("takes the mean cosine similarity of the generated questions to the question when an embedder is given", async () => {
    const { evaluateAnswerRelevancy } = await load();
    const { provider, requests } = scripted([{ content: '{"questions":["Which city is France\'s capital?","What river is in Paris?","Where is Paris?"]}', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }]);
    const result = await evaluateAnswerRelevancy({ question: "What is the capital of France?", answer: "Paris.", provider, embedder });
    expect(result.score).toBeCloseTo((1 + 0 + Math.SQRT1_2) / 3, 12);
    expect(result.calls).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 2, totalTokens: 7 });
    expect(result.details.method).toBe("embedding");
    expect(result.details.generatedQuestions).toHaveLength(3);
    expect(result.details.similarities?.[0]).toBeCloseTo(1, 12);
    expect(promptOf(requests[0]!)).toContain("Paris.");
    expect(promptOf(requests[0]!)).not.toContain("What is the capital of France?");
  });

  it("clamps a negative mean similarity to 0", async () => {
    const { evaluateAnswerRelevancy } = await load();
    const { provider } = scripted(['{"questions":["opposite"]}']);
    const opposite = vi.fn(async (texts: readonly string[]) => texts.map((text) => (text === "opposite" ? [-1, 0] : [1, 0])));
    expect((await evaluateAnswerRelevancy({ question: "q", answer: "a", provider, embedder: opposite })).score).toBe(0);
  });

  it("falls back to one model judgment on 0..1 without an embedder", async () => {
    const { evaluateAnswerRelevancy } = await load();
    const { provider, requests } = scripted([{ content: '{"score":0.75}', usage: { totalTokens: 9 } }]);
    const result = await evaluateAnswerRelevancy({ question: "What is the capital of France?", answer: "Paris.", provider });
    expect(result.score).toBe(0.75);
    expect(result.calls).toBe(1);
    expect(result.details.method).toBe("judge");
    expect(result.usage).toEqual({ totalTokens: 9 });
    expect(promptOf(requests[0]!)).toContain("What is the capital of France?");
  });

  it("rejects a judged score outside 0..1 or not a number", async () => {
    const { evaluateAnswerRelevancy } = await load();
    for (const reply of ['{"score":1.5}', '{"score":"high"}', '{"score":-0.1}', "{}"]) {
      const { provider } = scripted([reply]);
      expect((await failure(evaluateAnswerRelevancy({ question: "q", answer: "a", provider }))).code).toBe("invalid_judge_reply");
    }
  });

  it("rejects an embedder that returns the wrong number of vectors", async () => {
    const { evaluateAnswerRelevancy } = await load();
    const { provider } = scripted(['{"questions":["one","two"]}']);
    const short = vi.fn(async () => [[1, 0]]);
    expect((await failure(evaluateAnswerRelevancy({ question: "q", answer: "a", provider, embedder: short }))).code).toBe("invalid_embedding");
  });

  it("generates at most questionCount questions", async () => {
    const { evaluateAnswerRelevancy } = await load();
    const { provider } = scripted(['{"questions":["a","b","c","d"]}']);
    const result = await evaluateAnswerRelevancy({ question: "q", answer: "a", provider, embedder: async (texts) => texts.map(() => [1]), questionCount: 2 });
    expect(result.details.generatedQuestions).toEqual(["a", "b"]);
  });
});

describe("evaluateContextPrecision", () => {
  it("averages precision at each relevant rank over the ranked contexts", async () => {
    const { evaluateContextPrecision } = await load();
    const { provider } = scripted(['{"verdicts":[{"context":0,"relevant":true},{"context":1,"relevant":false},{"context":2,"relevant":true}]}']);
    const result = await evaluateContextPrecision({ question: "What is the capital of France?", contexts: CONTEXTS, provider });
    // (1/1 + 2/3) / 2
    expect(result.score).toBeCloseTo(5 / 6, 12);
    expect(result.calls).toBe(1);
    expect(result.details.verdicts).toEqual([
      { contextIndex: 0, relevant: true },
      { contextIndex: 1, relevant: false },
      { contextIndex: 2, relevant: true }
    ]);
    expect(result.details.precisionAtK).toEqual([1, 1 / 2, 2 / 3]);
  });

  it("scores 1 when only the top rank is relevant and 0 when none is", async () => {
    const { evaluateContextPrecision } = await load();
    const top = scripted(['{"verdicts":[{"context":0,"relevant":true},{"context":1,"relevant":false}]}']);
    expect((await evaluateContextPrecision({ question: "q", contexts: CONTEXTS.slice(0, 2), provider: top.provider })).score).toBe(1);
    const none = scripted(['{"verdicts":[{"context":0,"relevant":false},{"context":1,"relevant":false}]}']);
    expect((await evaluateContextPrecision({ question: "q", contexts: CONTEXTS.slice(0, 2), provider: none.provider })).score).toBe(0);
  });

  it("puts the reference in the prompt when given", async () => {
    const { evaluateContextPrecision } = await load();
    const { provider, requests } = scripted(['{"verdicts":[{"context":0,"relevant":true}]}']);
    await evaluateContextPrecision({ question: "q?", contexts: [CONTEXTS[0]!], reference: "REFERENCE-TEXT", provider });
    expect(promptOf(requests[0]!)).toContain("REFERENCE-TEXT");
  });

  it("rejects verdicts that skip a context", async () => {
    const { evaluateContextPrecision } = await load();
    const { provider } = scripted(['{"verdicts":[{"context":0,"relevant":true}]}']);
    expect((await failure(evaluateContextPrecision({ question: "q", contexts: CONTEXTS, provider }))).code).toBe("invalid_judge_reply");
  });

  it("rejects more contexts than maxContexts before any call", async () => {
    const { evaluateContextPrecision } = await load();
    const { provider, generate } = scripted([]);
    expect((await failure(evaluateContextPrecision({ question: "q", contexts: CONTEXTS, provider, maxContexts: 2 }))).code).toBe("invalid_input");
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("evaluateContextRecall", () => {
  it("scores the share of reference statements attributable to the contexts", async () => {
    const { evaluateContextRecall } = await load();
    const { provider } = scripted([
      '{"statements":["Paris is the capital","France borders Spain","France has a king","The Seine is a river"]}',
      '{"verdicts":[{"statement":0,"attributed":true,"context":0},{"statement":1,"attributed":true,"context":1},{"statement":2,"attributed":false,"context":null},{"statement":3,"attributed":true,"context":2}]}'
    ]);
    const result = await evaluateContextRecall({ reference: "Paris is the capital. France borders Spain. France has a king. The Seine is a river.", contexts: CONTEXTS, provider });
    expect(result.score).toBe(0.75);
    expect(result.calls).toBe(2);
    expect(result.details.statements[2]).toEqual({ statement: "France has a king", attributed: false, contextIndex: null });
    expect(result.details.truncated).toBe(false);
  });

  it("caps statements at maxStatements and reports it", async () => {
    const { evaluateContextRecall } = await load();
    const { provider } = scripted(['{"statements":["s0","s1","s2"]}', '{"verdicts":[{"statement":0,"attributed":true,"context":0}]}']);
    const result = await evaluateContextRecall({ reference: "r", contexts: CONTEXTS, provider, maxStatements: 1 });
    expect(result.score).toBe(1);
    expect(result.details.truncated).toBe(true);
  });

  it("throws a typed error on a verdict that names no known statement, without payload", async () => {
    const { evaluateContextRecall } = await load();
    const { provider } = scripted(['{"statements":["TOP-SECRET-REFERENCE"]}', '{"verdicts":[{"statement":4,"attributed":true,"context":0}]}']);
    const error = await failure(evaluateContextRecall({ reference: "TOP-SECRET-REFERENCE", contexts: CONTEXTS, provider }));
    expect(error.code).toBe("invalid_judge_reply");
    expect(error.message).not.toContain("TOP-SECRET");
  });
});

describe("cancellation", () => {
  it("rejects with the abort reason before any call when the signal is already aborted", async () => {
    const { evaluateFaithfulness } = await load();
    const { provider, generate } = scripted(["{}"]);
    const reason = new Error("stop now");
    await expect(evaluateFaithfulness({ answer: "a", contexts: CONTEXTS, provider, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects with the abort reason when the signal fires during a model call that ignores it", async () => {
    const { evaluateContextRecall } = await load();
    const controller = new AbortController();
    const provider: ModelProvider = { id: "slow", supports: ["text"], generate: () => new Promise<ModelResponse>(() => undefined) };
    const pending = evaluateContextRecall({ reference: "r", contexts: CONTEXTS, provider, signal: controller.signal });
    const reason = new Error("deadline");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it("hands the signal to the provider and the embedder", async () => {
    const { evaluateAnswerRelevancy } = await load();
    const controller = new AbortController();
    const { provider, requests } = scripted(['{"questions":["a"]}']);
    const embedder = vi.fn(async (texts: readonly string[], _signal?: AbortSignal) => texts.map(() => [1]));
    await evaluateAnswerRelevancy({ question: "q", answer: "a", provider, embedder, signal: controller.signal });
    expect(requests[0]?.signal).toBe(controller.signal);
    expect(embedder.mock.calls[0]?.[1]).toBe(controller.signal);
  });
});

describe("scorers", () => {
  const row = (rowId: string, correction: string): OmegaWeakTaskDatasetRow => ({
    protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
    rowId,
    taskInput: rowId,
    correction,
    fingerprint: rowId,
    createdAt: "2026-09-25T00:00:00.000Z",
    capability: "rag",
    judgeKind: "model-graded",
    failedJudge: { kind: "model-graded", reason: "graded against a reference" },
    evidenceRefs: [],
    sourceExperienceId: rowId
  });

  it("plugs a recall scorer into runModelGradedEval, reading the reference from the row", async () => {
    const { createContextRecallScorer } = await load();
    const { provider, requests } = scripted([
      '{"statements":["a","b"]}',
      '{"verdicts":[{"statement":0,"attributed":true,"context":0},{"statement":1,"attributed":true,"context":1}]}',
      '{"statements":["c","d"]}',
      '{"verdicts":[{"statement":0,"attributed":true,"context":0},{"statement":1,"attributed":false,"context":null}]}'
    ]);
    const scorer = createContextRecallScorer({ provider, contexts: CONTEXTS });
    const result = await runModelGradedEval([row("r1", "REFERENCE ONE"), row("r2", "REFERENCE TWO")], "rag-app", {
      outputs: { "rag-app": { r1: "answer one", r2: "answer two" } },
      scorer,
      passThreshold: 0.8
    });
    expect(result.rowResults.map((r) => r.score)).toEqual([1, 0.5]);
    expect(result.passCount).toBe(1);
    expect(promptOf(requests[0]!)).toContain("REFERENCE ONE");
    expect(promptOf(requests[2]!)).toContain("REFERENCE TWO");
  });

  it("resolves per-row contexts for a faithfulness scorer from the expected and actual text", async () => {
    const { createFaithfulnessScorer } = await load();
    const { provider, requests } = scripted(['{"claims":["x"]}', '{"verdicts":[{"claim":0,"supported":true,"context":0}]}']);
    const scorer = createFaithfulnessScorer({ provider, contexts: (expected) => [`context for ${expected}`] });
    expect(await scorer("ref", "an answer")).toBe(1);
    expect(promptOf(requests[1]!)).toContain("context for ref");
  });

  it("scores an answer relevancy scorer against a fixed question, and precision against the reference", async () => {
    const { createAnswerRelevancyScorer, createContextPrecisionScorer } = await load();
    const relevancy = scripted(['{"score":0.5}']);
    expect(await createAnswerRelevancyScorer({ provider: relevancy.provider, question: "Q-FIXED" })("ref", "answer")).toBe(0.5);
    expect(promptOf(relevancy.requests[0]!)).toContain("Q-FIXED");
    const precision = scripted(['{"verdicts":[{"context":0,"relevant":true}]}']);
    expect(await createContextPrecisionScorer({ provider: precision.provider, question: "Q", contexts: [CONTEXTS[0]!] })("REF-TEXT", "answer")).toBe(1);
    expect(promptOf(precision.requests[0]!)).toContain("REF-TEXT");
  });

  it("propagates the typed error from a scorer so a bad judge reply is not scored as 0", async () => {
    const { createContextRecallScorer } = await load();
    const { provider } = scripted(["garbage"]);
    const error = await failure(createContextRecallScorer({ provider, contexts: CONTEXTS })("ref", "answer"));
    expect(error.code).toBe("invalid_judge_reply");
  });
});

describe("option validation", () => {
  it("rejects a provider without generate, a bad maxCalls and an accessor option", async () => {
    const { evaluateContextRecall } = await load();
    const { provider } = scripted([]);
    expect((await failure(evaluateContextRecall({ reference: "r", contexts: CONTEXTS, provider: { id: "x", supports: ["text"] } as unknown as ModelProvider }))).code).toBe("invalid_input");
    expect((await failure(evaluateContextRecall({ reference: "r", contexts: CONTEXTS, provider, maxCalls: 0 }))).code).toBe("invalid_input");
    const withGetter = {
      contexts: CONTEXTS,
      provider,
      get reference() {
        throw new Error("getter must not run");
      }
    };
    expect((await failure(evaluateContextRecall(withGetter as never))).code).toBe("invalid_input");
  });

  it("does not read options from Object.prototype", async () => {
    const { evaluateContextRecall } = await load();
    const { provider } = scripted([]);
    Object.defineProperty(Object.prototype, "reference", { value: "polluted", configurable: true });
    try {
      expect((await failure(evaluateContextRecall({ contexts: CONTEXTS, provider } as never))).code).toBe("invalid_input");
    } finally {
      delete (Object.prototype as Record<string, unknown>).reference;
    }
  });
});
