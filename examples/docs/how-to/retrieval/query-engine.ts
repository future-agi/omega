import {
  createBM25Retriever,
  createQueryEngine,
  queryEngineTool,
  similarityCutoff,
  type ModelProvider,
  type Retriever,
  type RetrieverDocument,
} from "@omega/core";

/** A help-centre corpus. Each page has an `id`, which the answer's citations map back to. */
export const corpus: RetrieverDocument[] = [
  { id: "refunds", pageContent: "Refunds are issued within 14 days of a return reaching the warehouse.", metadata: {} },
  { id: "e1047", pageContent: "Error E1047 means the card issuer declined the charge; try another card.", metadata: {} },
  { id: "shipping", pageContent: "Orders ship within two business days from the nearest warehouse.", metadata: {} },
  { id: "returns", pageContent: "Start a return from Orders, then Return item, within 30 days of delivery.", metadata: {} },
];

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

/** BM25 retrieval that scores each page by the share of the question's words it contains. */
export function scoredRetriever(): Retriever {
  const bm25 = createBM25Retriever(corpus, { k: 3 });
  return {
    async invoke(query) {
      const asked = words(query);
      return (await bm25.invoke(query)).map((doc) => {
        const found = words(doc.pageContent);
        const score = [...asked].filter((word) => found.has(word)).length / asked.size;
        return { ...doc, metadata: { ...doc.metadata, score } };
      });
    },
  };
}

/** Retrieve, drop weak matches, and answer with citations. */
export function buildEngine(model: ModelProvider) {
  return createQueryEngine({
    retriever: scoredRetriever(),
    model,
    postprocessors: [similarityCutoff({ minScore: 0.3 })], // (1) drop sources that match too little
    maxSources: 3, // (2) cut the retrieved list before post-processing
    maxInputTokens: 2_000, // (3) the most tokens one model call's prompt may hold
  });
}

/** Stream one answer: the sources first, then each piece of text, then the full response. */
export async function main(model: ModelProvider, question = "How long do refunds take after a return?") {
  const engine = buildEngine(model);
  let pieces = 0;
  let text = "";
  for await (const event of engine.streamQuery(question)) { // (4) events arrive in order
    if (event.type === "sources") console.log(`sources: ${event.sources.map((source) => source.id).join(", ")}`);
    if (event.type === "text") {
      pieces += 1; // (5) a UI would append event.text here
      text += event.text;
    }
    if (event.type === "done") {
      console.log(`streamed: ${pieces} text events`);
      console.log(`answer: ${event.response.answer}`);
      console.log(`cited: ${event.response.sourceIds.join(", ")} (calls: ${event.response.calls})`);
      return { response: event.response, text, pieces };
    }
  }
  throw new Error("the stream ended without a response");
}

/** The engine as a read-only tool an agent can call. */
export function buildTool(model: ModelProvider) {
  return queryEngineTool(buildEngine(model), { name: "ask_help_centre" });
}
