import {
  InMemoryKnowledgeGraphStore, createKnowledgeGraphIndex, knowledgeGraphTools, llmTripletExtractor, schemaTripletExtractor,
  type Doc, type ModelProvider,
} from "@omega/core";

/** Two chunks of one history page. The second names Babbage in lower case. */
export const chunks: Doc[] = [
  { id: "people", pageContent: "Ada Lovelace worked with Charles Babbage.", metadata: { source: "history.md" } },
  { id: "machine", pageContent: "charles babbage designed the Analytical Engine.", metadata: { source: "history.md" } },
];

/** Build the graph in memory: free-form extraction, walks of up to two edges. */
export function createIndex(model: ModelProvider) {
  return createKnowledgeGraphIndex({
    model,
    store: new InMemoryKnowledgeGraphStore(), // (1) swap in cypherKnowledgeGraphStore({ client }) for a graph database
    extractors: [llmTripletExtractor({ maxTripletsPerChunk: 5 })], // (2) one model call per chunk
    pathDepth: 2, // (3) edges followed from each matched entity
  });
}

/** The schema-guided extractor: only the listed labels and relations are kept. */
export const schemaExtractor = schemaTripletExtractor({
  entityLabels: ["Person", "Machine"],
  relations: ["WORKED_WITH", "DESIGNED"],
  validationSchema: [["Person", "WORKED_WITH", "Person"], ["Person", "DESIGNED", "Machine"]],
});

/** Insert the chunks, retrieve for a question and list the agent tools. */
export async function main(model: ModelProvider) {
  const index = createIndex(model);
  const inserted = await index.insert(chunks);
  console.log(`inserted ${inserted.triplets} triplets from ${inserted.chunks} chunks`);
  const results = await index.retrieve("Who worked with Ada Lovelace?");
  for (const result of results) console.log(result.pageContent.split("\n").join(" | "));
  const tools = knowledgeGraphTools(index); // (4) the insert tool asks for approval on every call
  console.log(`tools: ${tools.map((tool) => tool.name).join(", ")}`);
  return { inserted, results, tools };
}
