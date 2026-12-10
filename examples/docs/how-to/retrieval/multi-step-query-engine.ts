import { createBM25Retriever, createMultiStepQueryEngine, type ModelProvider, type RetrieverDocument } from "@omega/core";

/** Pages from an internal wiki. Each has an `id`, which the answer's citations map back to. */
export const wiki: RetrieverDocument[] = [
  { id: "wiki-billing-owner", pageContent: "The payments team owns the billing service.", metadata: {} },
  { id: "wiki-payments-lead", pageContent: "Priya Raman leads the payments team.", metadata: {} },
  { id: "wiki-priya-base", pageContent: "Priya Raman is based in Lisbon.", metadata: {} },
  { id: "wiki-search-team", pageContent: "The search team owns the indexing service and is led by Tom Ellis.", metadata: {} },
];

/** One engine over one retriever; the step model writes each next sub-question from the earlier answers. */
export function createEngine(model: ModelProvider) {
  return createMultiStepQueryEngine({
    retriever: createBM25Retriever(wiki, { k: 1 }), // (1)
    model,
    indexSummary: "An internal wiki about teams, owners and people.", // (2) shown to the step model
    maxSteps: 4, // (3) the most steps one ask runs
    earlyStopping: true, // (4) the step model may reply done
    synthesis: { mode: "compact", maxInputTokens: 2_000 }, // (5) each synthesis call's prompt budget
    maxCalls: 12, // (6) every step call, step answer and the final answer together
  });
}

/** Ask a question that needs two hops and print each step, the answer and the cited documents. */
export async function main(model: ModelProvider, question = "Who leads the team that owns the billing service, and where are they based?") {
  const result = await createEngine(model).ask(question);
  for (const [index, step] of result.steps.entries()) console.log(`step ${index + 1}: ${step.question} -> ${step.answer}`);
  console.log(`answer: ${result.answer}`);
  console.log(`sources: ${result.sourceIds.join(", ")} (stop: ${result.stopReason}, calls: ${result.calls})`);
  return result;
}
