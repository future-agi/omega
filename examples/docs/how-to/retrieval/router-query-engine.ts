import {
  createBM25Retriever, createQueryEngine, createRouterQueryEngine,
  type ModelProvider, type RetrieverDocument,
} from "@omega/core";

/** Two sources, each with its own query engine. */
export const sources: Record<"guides" | "billing", RetrieverDocument[]> = {
  guides: [
    { id: "rotate-key", pageContent: "Rotate an API key from Settings, then Keys.", metadata: {} },
    { id: "install", pageContent: "Install the CLI and configure your workspace.", metadata: {} },
  ],
  billing: [
    { id: "refunds", metadata: {},
      pageContent: "Refunds for a double charge are issued within 14 days." },
    { id: "plan-change", metadata: {},
      pageContent: "After a plan change, the new price is charged on the next invoice." },
  ],
};

/** One entry per source: a name, a description the selector reads, and the source's own engine. */
export function createEngines(model: ModelProvider) {
  const engine = (docs: RetrieverDocument[]) =>
    createQueryEngine({ retriever: createBM25Retriever(docs, { k: 1 }), model });
  return [
    { name: "guides", // (1)
      description: "Setup guides: install, configure, API key rotation.",
      engine: engine(sources.guides) },
    { name: "billing",
      description: "Billing: invoices, refunds, charges and plan prices.",
      engine: engine(sources.billing) },
  ];
}

/** Ask the model for one engine per question; `guides` answers when it picks none. */
export function routeToOne(model: ModelProvider) {
  return createRouterQueryEngine({
    engines: createEngines(model), model, fallback: "guides", // (1)
  });
}

/** Ask the model for up to both engines, and combine their answers in one cited answer. */
export function routeToSeveral(model: ModelProvider) {
  return createRouterQueryEngine({
    engines: createEngines(model), selector: "multi", model, // (1)
  });
}

/** Print which engine, or engines, answered each question, and the answer. */
export async function main(model: ModelProvider) {
  const one = await routeToOne(model).query("How do I rotate my API key?");
  const several = await routeToSeveral(model).query(
    "How do I rotate my API key, and when are refunds for a double charge issued?",
  );
  for (const [label, result] of [["one", one], ["several", several]] as const) {
    const names = result.metadata.selected.map((choice) => choice.name).join(", "); // (2)
    console.log(`${label}: ${names} -> ${result.answer}`);
  }
  return { one, several };
}
