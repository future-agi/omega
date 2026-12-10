import { createBM25Retriever, createQueryEngine, createSelfCorrectingQueryEngine, type ModelProvider, type RetrieverDocument } from "@omega/core";

/** Pages from a help centre. Each has an `id`, which the answer's citations map back to. */
export const help: RetrieverDocument[] = [
  { id: "help-refunds", pageContent: "Refunds are issued within 14 days.", metadata: {} },
  { id: "help-shipping", pageContent: "Shipping takes five days.", metadata: {} },
  { id: "help-cards", pageContent: "Card errors are retried once.", metadata: {} },
];

/** A query engine that checks each answer against its sources and retries an answer that fails the check. */
export function createEngine(model: ModelProvider) {
  const engine = createQueryEngine({ retriever: createBM25Retriever(help, { k: 2 }), model });
  return createSelfCorrectingQueryEngine({
    engine,
    model, // the judge and the rewrite model
    evaluate: "faithfulness", // (1) every claim in the answer must be supported by a source
    minScore: 0.8, // (2) the share of supported claims that passes
    strategy: "rewrite", // (3) a failed answer gets a new search query written from the feedback
    maxRetries: 2, // (4) at most three answers
  });
}

/** Ask a question and print each attempt, the final answer and whether it passed. */
export async function main(model: ModelProvider, question = "What is the refund window?") {
  const result = await createEngine(model).query(question);
  for (const [index, attempt] of result.attempts.entries()) {
    console.log(`attempt ${index + 1}: ${attempt.query} -> ${attempt.pass ? "pass" : `fail (${attempt.feedbackCode})`}`);
  }
  console.log(`answer: ${result.answer}`);
  console.log(`pass: ${result.pass} (calls: ${result.calls})`);
  return result;
}
