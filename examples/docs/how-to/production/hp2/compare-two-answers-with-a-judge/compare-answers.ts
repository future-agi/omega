import type { ModelProvider, ModelRequest, ModelResponse, OmegaWeakTaskDatasetRow, RagEmbedder } from "@omega/core";
import {
  createPairwiseScorer, evaluatePairwise, evaluateSemanticSimilarity, OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, runModelGradedEval
} from "@omega/core";

export const QUESTION = "How long do refunds take?";
export const ANSWER = "Refunds take 14 days and go back to the original payment method.";
export const REFERENCE = "Refunds take 14 days.";

/** A judge that replies from a script, so the page runs with no key. Swap in your own provider. */
export function scriptedJudge(replies: readonly string[]): ModelProvider {
  let next = 0;
  return {
    id: "scripted-judge",
    supports: ["text"],
    generate: async (_request: ModelRequest): Promise<ModelResponse> => ({ content: replies[next++] ?? "{}" })
  };
}

/** A stand-in embedder with fixed vectors; use a real one, such as createVertexEmbedder, in your app. */
export const embedder: RagEmbedder = async (texts) => texts.map((text) => (text === REFERENCE ? [3, 4] : [1, 0]));

const row = (rowId: string, correction: string): OmegaWeakTaskDatasetRow => ({
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, rowId, taskInput: rowId, correction,
  fingerprint: rowId, createdAt: "2026-11-19T00:00:00.000Z", capability: "rag",
  judgeKind: "model-graded", failedJudge: { kind: "model-graded", reason: "graded against a reference" },
  evidenceRefs: [], sourceExperienceId: rowId
});

export async function main() {
  const consistent = await evaluatePairwise({ // (1)
    question: QUESTION,
    answer: ANSWER,
    reference: REFERENCE,
    provider: scriptedJudge([
      '{"winner":"A","reason":"It also says where the money goes."}',
      '{"winner":"B","reason":"It also says where the money goes."}'
    ])
  });
  const biased = await evaluatePairwise({ // (2)
    question: QUESTION,
    answer: ANSWER,
    reference: REFERENCE,
    provider: scriptedJudge(['{"winner":"A","reason":"First is better."}', '{"winner":"A","reason":"First is better."}'])
  });
  const similarity = await evaluateSemanticSimilarity({ answer: ANSWER, reference: REFERENCE, embedder, threshold: 0.5 }); // (1)
  const scorer = createPairwiseScorer({ // (1)
    question: QUESTION,
    provider: scriptedJudge([
      '{"winner":"A","reason":"Better."}',
      '{"winner":"B","reason":"Better."}'
    ])
  });
  const graded = await runModelGradedEval([row("refunds", REFERENCE)], "app", { outputs: { app: { refunds: ANSWER } }, scorer });
  console.log(`consistent win: ${consistent.details.verdict}, score ${consistent.score}`);
  console.log(`position bias: ${biased.details.verdict}, score ${biased.score}, consistent ${String(biased.details.consistent)}`);
  console.log(`similarity ${similarity.similarity.toFixed(2)}, passing ${String(similarity.passing)}`);
  console.log(`scorer pass rate ${graded.passRate}`);
  return { consistent, biased, similarity, graded };
}

if (process.argv[1] === import.meta.filename) await main();
