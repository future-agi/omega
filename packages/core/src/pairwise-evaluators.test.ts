import { describe, expect, it, vi } from "vitest";
import { OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, type OmegaWeakTaskDatasetRow } from "./learning-dataset.js";
import { runModelGradedEval } from "./model-graded-evaluator.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Each test loads the module itself, so a missing module fails every test by name.
const load = () => import("./pairwise-evaluators.js");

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

const win = (winner: "A" | "B" | "tie") => JSON.stringify({ winner, reason: ` because ${winner} ` });
const QUESTION = "What is the capital of France?";
const ANSWER = "Paris, on the Seine.";
const REFERENCE = "Paris.";

async function failure(work: Promise<unknown>): Promise<{ code: unknown; message: string }> {
  const { PairwiseEvaluatorError } = await load();
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(PairwiseEvaluatorError);
    const typed = error as InstanceType<typeof PairwiseEvaluatorError>;
    return { code: typed.code, message: typed.message };
  }
  throw new Error("expected a rejection");
}

describe("evaluatePairwise", () => {
  it("a consistent answer win over both orders scores 1 with consistent true", async () => {
    const { evaluatePairwise } = await load();
    const { provider, generate } = scripted([win("A"), win("B")]);
    const result = await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider });
    expect(result.score).toBe(1);
    expect(result.calls).toBe(2);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result.details).toEqual({ verdict: "answer", firstVerdict: "answer", swappedVerdict: "answer", consistent: true, reasons: ["because A", "because B"] });
  });

  it("verdicts that disagree across the swap score a tie of 0.5 with consistent false", async () => {
    const { evaluatePairwise } = await load();
    const { provider } = scripted([win("A"), win("A")]);
    const result = await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider });
    expect(result.score).toBe(0.5);
    expect(result.details).toMatchObject({ verdict: "tie", firstVerdict: "answer", swappedVerdict: "reference", consistent: false });
    const tied = scripted([win("tie"), win("tie")]);
    const second = await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider: tied.provider });
    expect(tied.generate).toHaveBeenCalledTimes(2);
    expect(second.details).toMatchObject({ verdict: "tie", consistent: true });
    const lost = scripted([win("B"), win("A")]);
    expect((await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider: lost.provider })).score).toBe(0);
  });

  it("the swapped call shows the reference as A and the answer as B, and its verdict maps back", async () => {
    const { evaluatePairwise } = await load();
    const { provider, requests } = scripted([win("A"), win("B")]);
    await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider });
    expect(promptOf(requests[0]!)).toContain(`Answer A: ${JSON.stringify(ANSWER)}`);
    expect(promptOf(requests[0]!)).toContain(`Answer B: ${JSON.stringify(REFERENCE)}`);
    expect(promptOf(requests[1]!)).toContain(`Answer A: ${JSON.stringify(REFERENCE)}`);
    expect(promptOf(requests[1]!)).toContain(`Answer B: ${JSON.stringify(ANSWER)}`);
  });

  it("enforceConsensus false makes one judge call and leaves swappedVerdict null", async () => {
    const { evaluatePairwise } = await load();
    const { provider, generate } = scripted([win("B")]);
    const result = await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider, enforceConsensus: false });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.score).toBe(0);
    expect(result.details).toMatchObject({ verdict: "reference", firstVerdict: "reference", swappedVerdict: null, consistent: null });
  });

  it("a judge reply that is not strict JSON or names an unknown winner is invalid_judge_reply", async () => {
    const { evaluatePairwise } = await load();
    for (const reply of ["A is better", '{"winner":"C","reason":"x"}', '{"winner":"A"}', '{"winner":"A","reason":3}', "x".repeat(40_000)]) {
      const { provider } = scripted([reply]);
      expect((await failure(evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider }))).code).toBe("invalid_judge_reply");
    }
    const fenced = scripted(["```json\n" + win("A") + "\n```", win("B")]);
    expect((await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider: fenced.provider })).score).toBe(1);
  });

  it("a null content part or a non-object provider reply is invalid_judge_reply, not invalid_input", async () => {
    const { evaluatePairwise } = await load();
    for (const reply of [{ content: [null] } as never, null as never, "text" as unknown as ModelResponse]) {
      const provider: ModelProvider = { id: "judge-fixture", supports: ["text"], generate: async () => reply };
      expect((await failure(evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider }))).code).toBe("invalid_judge_reply");
    }
  });

  it("maxCalls 1 with enforceConsensus rejects with max_calls_exceeded before the second call", async () => {
    const { evaluatePairwise } = await load();
    const { provider, generate } = scripted([win("A"), win("B")]);
    expect((await failure(evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider, maxCalls: 1 }))).code).toBe("max_calls_exceeded");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("the prompt carries the question and both answers as JSON strings", async () => {
    const { evaluatePairwise } = await load();
    const tricky = 'He said "stop"\nthen left';
    const { provider, requests } = scripted([win("A"), win("B")]);
    await evaluatePairwise({ question: QUESTION, answer: tricky, reference: REFERENCE, provider, criteria: "be concise" });
    const prompt = promptOf(requests[0]!);
    expect(prompt).toContain(JSON.stringify(QUESTION));
    expect(prompt).toContain(JSON.stringify(tricky));
    expect(prompt).toContain(JSON.stringify(REFERENCE));
    expect(prompt).toContain("be concise");
    expect(prompt).toContain('{"winner"');
  });
});

describe("evaluateSemanticSimilarity", () => {
  it("semantic similarity passes at the threshold and fails just below it", async () => {
    const { evaluateSemanticSimilarity } = await load();
    const embedder = vi.fn(async () => [[1, 0], [3, 4]]);
    const at = await evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder, threshold: 0.6 });
    expect(at).toEqual({ score: 0.6, similarity: 0.6, passing: true, threshold: 0.6, calls: 1 });
    expect(embedder).toHaveBeenCalledWith(["a", "b"], undefined);
    const below = await evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder, threshold: 0.61 });
    expect(below.passing).toBe(false);
    const defaulted = await evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder });
    expect(defaulted.threshold).toBe(0.8);
    const negative = await evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder: async () => [[1, 0], [-1, 0]] });
    expect(negative).toMatchObject({ score: 0, similarity: -1, passing: false });
    const zero = await evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder: async () => [[0, 0], [1, 0]] });
    expect(zero.similarity).toBe(0);
  });

  it("a wrong vector count, mismatched dimensions or a non-finite value is invalid_embedding", async () => {
    const { evaluateSemanticSimilarity } = await load();
    for (const vectors of [[[1, 0]], [[1, 0], [1]], [[1, 0], [Number.NaN, 1]], [[], []], [[1, 0], [1, 0], [1, 0]]]) {
      const result = await failure(evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder: async () => vectors as never }));
      expect(result.code).toBe("invalid_embedding");
    }
    expect((await failure(evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder: async () => { throw new Error("secret-detail"); } }))).code).toBe("model_failed");
  });

  it("a sparse vector, an accessor element or a Proxy vector is invalid_embedding", async () => {
    const { evaluateSemanticSimilarity } = await load();
    const sparse: number[] = [1];
    sparse.length = 2;
    const accessor: number[] = [1, 0];
    Object.defineProperty(accessor, 1, { get: () => 0, enumerable: true });
    for (const vector of [sparse, accessor, new Proxy([1, 0], {})]) {
      const result = await failure(evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder: async () => [[1, 0], vector] }));
      expect(result.code).toBe("invalid_embedding");
    }
  });
});

describe("option validation", () => {
  it("refuses an out-of-range threshold or an over-long answer without naming the value", async () => {
    const { evaluatePairwise, evaluateSemanticSimilarity, PAIRWISE_EVALUATOR_LIMITS } = await load();
    const { provider, generate } = scripted([]);
    const base = { question: QUESTION, answer: ANSWER, reference: REFERENCE, provider };
    const embedder = async () => [[1], [1]];
    const secret = "made-up-secret-value";
    const results = [
      await failure(evaluatePairwise({ ...base, answer: `${secret}${"x".repeat(PAIRWISE_EVALUATOR_LIMITS.maxTextChars)}` })),
      await failure(evaluatePairwise({ ...base, answer: "  " })),
      await failure(evaluatePairwise({ ...base, criteria: "c".repeat(2_001) })),
      await failure(evaluatePairwise({ ...base, maxCalls: 0 })),
      await failure(evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder, threshold: 1.5 })),
      await failure(evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder, threshold: Number.NaN })),
      await failure(evaluateSemanticSimilarity({ answer: "a", reference: secret, embedder: "no" as never })),
      await failure(evaluatePairwise({ ...base, get reference() { return REFERENCE; } } as never)),
      await failure(evaluatePairwise(new Proxy(base, {}) as never))
    ];
    for (const result of results) {
      expect(result.code).toBe("invalid_input");
      expect(result.message).not.toContain(secret);
    }
    expect(generate).not.toHaveBeenCalled();
    expect(Object.isFrozen(PAIRWISE_EVALUATOR_LIMITS)).toBe(true);
    expect(PAIRWISE_EVALUATOR_LIMITS).toEqual({ maxTextChars: 100_000, maxReasonChars: 2_000, maxDimensions: 65_536 });
  });

  it("a non-boolean enforceConsensus is a TypeError that names the option and not the value", async () => {
    const { evaluatePairwise } = await load();
    const { provider, generate } = scripted([win("A"), win("B")]);
    const secret = "made-up-secret-value";
    for (const value of [secret, 1, null]) {
      let caught: unknown;
      try {
        await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider, enforceConsensus: value as never });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as TypeError).constructor).toBe(TypeError);
      expect((caught as TypeError).message).toBe("evaluatePairwise: enforceConsensus must be true or false.");
    }
    expect(generate).not.toHaveBeenCalled();
    expect((await evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider, enforceConsensus: true })).calls).toBe(2);
  });

  it("an aborted signal rejects with the signal's reason and sends no further call", async () => {
    const { evaluatePairwise, evaluateSemanticSimilarity } = await load();
    const reason = new Error("stop now");
    const controller = new AbortController();
    const { provider, generate } = scripted([win("A"), win("B")]);
    const slow = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
      void request;
      controller.abort(reason);
      return { content: win("A") };
    });
    await expect(evaluatePairwise({ question: QUESTION, answer: ANSWER, reference: REFERENCE, provider: { ...provider, generate: slow }, signal: controller.signal })).rejects.toBe(reason);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
    const embedder = vi.fn(async () => [[1], [1]]);
    await expect(evaluateSemanticSimilarity({ answer: "a", reference: "b", embedder, signal: controller.signal })).rejects.toBe(reason);
    expect(embedder).not.toHaveBeenCalled();
  });
});

describe("scorers and exports", () => {
  it("createPairwiseScorer plugs into runModelGradedEval and its pass count counts wins", async () => {
    const { createPairwiseScorer, createSemanticSimilarityScorer } = await load();
    const { provider, requests } = scripted([win("A"), win("B"), win("B"), win("A")]);
    const scorer = createPairwiseScorer({ provider, question: QUESTION });
    const result = await runModelGradedEval([row("r1", "REFERENCE ONE"), row("r2", "REFERENCE TWO")], "app", {
      outputs: { app: { r1: "answer one", r2: "answer two" } },
      scorer,
      passThreshold: 0.8
    });
    expect(result.rowResults.map((r) => r.score)).toEqual([1, 0]);
    expect(result.passCount).toBe(1);
    expect(promptOf(requests[0]!)).toContain(JSON.stringify("REFERENCE ONE"));
    expect(promptOf(requests[0]!)).toContain(JSON.stringify("answer one"));
    const similarity = createSemanticSimilarityScorer({ embedder: async () => [[1, 0], [1, 0]] });
    expect(await similarity("ref", "ans")).toBe(1);
  });

  it("evaluatePairwise and PairwiseEvaluatorError are exported from the package root", async () => {
    const root: Record<string, unknown> = { ...(await import("./index.js")) };
    for (const name of ["evaluatePairwise", "evaluateSemanticSimilarity", "createPairwiseScorer", "createSemanticSimilarityScorer", "PairwiseEvaluatorError"]) {
      expect(typeof root[name], name).toBe("function");
    }
    expect(Object.isFrozen(root["PAIRWISE_EVALUATOR_LIMITS"])).toBe(true);
  }, 60_000);
});
