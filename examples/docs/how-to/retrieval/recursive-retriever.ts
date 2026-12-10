import {
  createBM25Retriever, createIndexNode, createRecursiveRetriever, type RecursiveQueryEngine, type RetrieverDocument,
} from "@omega/core";

/** The chunks of two reports, one retriever per report. */
export const chunks: Record<"report-2024" | "report-2025", RetrieverDocument[]> = {
  "report-2024": [
    { id: "r24-revenue", pageContent: "Revenue in 2024 was 9 million.", metadata: {} },
    { id: "r24-staff", pageContent: "Headcount in 2024 was 60.", metadata: {} },
  ],
  "report-2025": [
    { id: "r25-revenue", pageContent: "Revenue in 2025 was 12 million.", metadata: {} },
    { id: "r25-staff", pageContent: "Headcount in 2025 was 80.", metadata: {} },
  ],
};

/** A stand-in query engine over a finance table; any object with `ask` fits. */
export const financeTable: RecursiveQueryEngine = {
  async ask() {
    return { answer: "Revenue by year: 2024 is 9 million, 2025 is 12 million.", sourceIds: ["finance-table"] };
  },
};

/** One summary per report, each linking to that report's chunk retriever, and one linking to the table. */
export function createSummaries(): RetrieverDocument[] {
  return [
    createIndexNode({ id: "s-2024", text: "Annual report 2024: revenue and headcount.", targetId: "report-2024" }), // (1)
    createIndexNode({ id: "s-2025", text: "Annual report 2025: revenue and headcount.", targetId: "report-2025" }),
    createIndexNode({ id: "s-table", text: "Finance table: revenue by year.", targetId: "table" }),
  ];
}

/** The root searches the summaries; each link is followed to the target it names. */
export function createNestedRetriever() {
  return createRecursiveRetriever({
    root: "summaries",
    targets: {
      summaries: { retriever: createBM25Retriever(createSummaries(), { k: 2 }) },
      "report-2024": { retriever: createBM25Retriever(chunks["report-2024"], { k: 1 }) }, // (2)
      "report-2025": { retriever: createBM25Retriever(chunks["report-2025"], { k: 1 }) },
      table: { queryEngine: financeTable }, // (3)
    },
    maxDepth: 3,
  });
}

/** Search the nested indexes and print each document with the targets it came through. */
export async function main(question = "What was the revenue in the 2025 report?") {
  const retriever = createNestedRetriever();
  const { documents, visits, dropped } = await retriever.retrieve(question);
  for (const doc of documents) console.log(`${doc.id}: ${doc.pageContent} [${(doc.metadata.recursiveTrail as string[]).join(" > ")}]`);
  console.log(`visits: ${visits}, dropped: ${JSON.stringify(dropped)}`);
  return documents;
}

if (process.argv[1] === import.meta.filename) {
  await main();
}
