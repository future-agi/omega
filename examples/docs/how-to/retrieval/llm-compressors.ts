import {
  createCompressorPipeline, createContextualCompressionRetriever, createLlmChainExtractor, createLlmChainFilter,
  type ModelProvider, type Retriever, type RetrieverDocument,
} from "@omega/core";

/** Three help pages. Only the returns page answers a question about refund time. */
export const documents: RetrieverDocument[] = [
  { id: "returns", pageContent: "Returns\nRefunds are issued within 14 days of a return.\nReturn labels are free.", metadata: { source: "help/returns" } },
  { id: "shipping", pageContent: "Shipping\nOrders ship in two business days.\nExpress shipping costs extra.", metadata: { source: "help/shipping" } },
  { id: "careers", pageContent: "Careers\nWe are hiring engineers in Berlin.", metadata: { source: "help/careers" } },
];

/** Any retriever works; this one returns every page, the way a loose search would. */
export const base: Retriever = { async invoke() { return documents; } };

/** Drop irrelevant pages with a yes/no call each, then keep only the relevant lines of what is left. */
export function createRetriever(model: ModelProvider): Retriever {
  return createContextualCompressionRetriever({
    baseRetriever: base,
    compressor: createCompressorPipeline([
      createLlmChainFilter({ provider: model, concurrency: 3 }), // (1) one model call per page
      createLlmChainExtractor({ provider: model, verbatimOnly: true }), // (2) one call per page that is left
    ]),
  });
}

/** Retrieve for one question and print what the model kept of each page. */
export async function main(model: ModelProvider): Promise<RetrieverDocument[]> {
  const kept = await createRetriever(model).invoke("How long do refunds take?");
  for (const doc of kept) console.log(`${doc.id}: ${doc.pageContent}`);
  return kept;
}
