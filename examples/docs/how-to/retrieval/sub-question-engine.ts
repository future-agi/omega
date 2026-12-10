import { createBM25Retriever, type ModelProvider, type RetrieverDocument } from "@omega/core";
// The functions come from the package root.
import { createSubQuestionEngine } from "@omega/core";

/** Pages from the 2025 annual report. Each has an `id`, which the answer's citations map back to. */
export const report2025: RetrieverDocument[] = [
  { id: "report-q3-revenue", pageContent: "Q3 revenue in 2025 was 12.4 million dollars, up 18 percent.", metadata: {} },
  { id: "report-headcount", pageContent: "Headcount at the end of 2025 was 84 people.", metadata: {} },
];

/** Pages from the 2024 guidance letter. */
export const guidance2024: RetrieverDocument[] = [
  { id: "guidance-q3-revenue", pageContent: "Guidance for Q3 revenue in 2025 was 11 million dollars.", metadata: {} },
  { id: "guidance-margin", pageContent: "Gross margin guidance for 2025 was 62 percent.", metadata: {} },
];

/** One engine over two named sources; the planner routes each sub-question by name. */
export function createEngine(model: ModelProvider) {
  return createSubQuestionEngine({
    sources: [
      { name: "report-2025", description: "The 2025 annual report: results", retriever: createBM25Retriever(report2025, { k: 1 }) }, // (1)
      { name: "guidance-2024", description: "The 2024 guidance letter: targets", retriever: createBM25Retriever(guidance2024, { k: 1 }) },
    ],
    model,
    maxSubQuestions: 4, // (2) the most sub-questions kept from the plan
    concurrency: 2, // (3) sub-questions answered at once
    synthesis: { mode: "compact", maxInputTokens: 2_000 }, // (4) each synthesis call's prompt budget
    maxCalls: 8, // (5) planning, every sub-answer and the final answer together
  });
}

/** Ask one comparison question and print the sub-answers and the cited documents. */
export async function main(model: ModelProvider, question = "How did Q3 revenue in the 2025 report compare with the 2024 guidance?") {
  const result = await createEngine(model).ask(question);
  for (const item of result.subQuestions) console.log(`${item.source}: ${item.question} -> ${item.answer}`);
  console.log(`answer: ${result.answer}`);
  console.log(`sources: ${result.sourceIds.join(", ")} (calls: ${result.calls})`);
  return result;
}
