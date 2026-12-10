# Build a knowledge graph from documents
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/knowledge-graph-index.ts applies-to=sdk -->

Have a model read your documents, write the facts it finds into a graph, and look facts up by entity. Use it when a question depends on how things relate, such as who worked with whom, and the relations are not in a graph.

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)).
- A text model provider (the check below uses `functionModel` offline).
- For Cypher queries over the graph, see [Answer questions from a knowledge graph](answer-questions-from-a-knowledge-graph.md).

## Steps

<!-- steps -->
### Insert the documents

Each document is one chunk (split long text first); the model sees chunk text only. Source ids default to a sha256 of the text when `id` is omitted.

<!-- include: examples/docs/how-to/retrieval/knowledge-graph-index.ts#L6-L10 -->
```ts
/** Two chunks of one history page. The second names Babbage in lower case. */
export const chunks: Doc[] = [
  { id: "people", pageContent: "Ada Lovelace worked with Charles Babbage.", metadata: { source: "history.md" } },
  { id: "machine", pageContent: "charles babbage designed the Analytical Engine.", metadata: { source: "history.md" } },
];
```

### Choose an extractor

`llmTripletExtractor` lets the model pick entities and relations: one call per chunk, at most `maxTripletsPerChunk` triplets (1 to 50, default 10), every entity labelled `ENTITY`. `schemaTripletExtractor` lists the allowed `entityLabels`, `relations` and, optionally, label-relation-label triples in `validationSchema`. An entity label is 1 to 64 characters of `A-Z a-z 0-9` with single inner underscores; any other makes the factory throw `invalid_option`. With `strict` (the default) it drops triplets outside the schema and counts them in `dropped`; `strict: false` keeps them.

<!-- include: examples/docs/how-to/retrieval/knowledge-graph-index.ts#L22-L27 -->
```ts
/** The schema-guided extractor: only the listed labels and relations are kept. */
export const schemaExtractor = schemaTripletExtractor({
  entityLabels: ["Person", "Machine"],
  relations: ["WORKED_WITH", "DESIGNED"],
  validationSchema: [["Person", "WORKED_WITH", "Person"], ["Person", "DESIGNED", "Machine"]],
});
```

Relations are upper-cased, and each run of characters other than `A-Z a-z 0-9` becomes one underscore: `worked with` is stored as `WORKED_WITH`. A model-written label is cleaned alike but keeps its case. A triplet is dropped and counted in `dropped` when its relation or label is empty after cleaning, or its relation is missing or over 64 characters; a missing or over-long label becomes `ENTITY`. A node is one case-folded label and name: `Charles Babbage` and `charles babbage` are one node, as are `Person` and `PERSON`.

### Build the index

The index calls the model once per chunk and extractor, then writes all triplets in one store call. `maxCalls` (default 1,000) caps the model calls of one `insert` or `retrieve`. An insert that needs more rejects with `max_calls` before any model call.

<!-- include: examples/docs/how-to/retrieval/knowledge-graph-index.ts#L12-L20 -->
```ts
/** Build the graph in memory: free-form extraction, walks of up to two edges. */
export function createIndex(model: ModelProvider) {
  return createKnowledgeGraphIndex({
    model,
    store: new InMemoryKnowledgeGraphStore(), // (1) swap in cypherKnowledgeGraphStore({ client }) for a graph database
    extractors: [llmTripletExtractor({ maxTripletsPerChunk: 5 })], // (2) one model call per chunk
    pathDepth: 2, // (3) edges followed from each matched entity
  });
}
```

| Store | Use it for | Notes |
| --- | --- | --- |
| `InMemoryKnowledgeGraphStore` | Tests and small graphs | Default. Nothing is saved. |
| `cypherKnowledgeGraphStore({ client })` | Neo4j, Memgraph, FalkorDB | Parameterized `MERGE`; reads use `runRead` when the client has it. |
| `cypherKnowledgeGraphStore({ client, dialect: "kuzu" })` | Kuzu | Node and relationship tables must already exist. Keeps one `sourceId` per edge. |

The Cypher store passes names and source ids only as parameters. A label or relation is spliced into a statement only when it is 1 to 64 characters of `A-Z a-z 0-9 _`; any other fails the write with `store_failed` before a statement is sent. Give its client a user that writes only that graph.

### Retrieve by entity and give the tools to an agent

`retrieve` makes one model call that turns the question into up to `maxKeywords` entity names and synonyms (default 10). The store walks up to `pathDepth` edges (1 to 3, default 1) from every node with a matching name, and each walk is one document of `subject -[RELATION]-> object` lines. Its metadata holds `sourceIds` and, with `includeText` (default true), the `text` of each source chunk this index inserted; with `false` the index keeps no chunk text.

`knowledgeGraphTools` returns `knowledge_graph_retrieve`, which is read-only, and `knowledge_graph_insert`, which asks for approval on every call; `{ insertTool: false }` leaves it out. Both pass the run's `signal` on, so a stopped run starts no more calls.

<!-- include: examples/docs/how-to/retrieval/knowledge-graph-index.ts#L29-L39 -->
```ts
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
```

### Find entities by meaning and combine retrievers

Pass `entityVectorStore`, any `VectorStore` such as `InMemoryVectorStore`, and `insert` writes one document per entity name. Then `retrieve` also walks from the entities nearest the question, with no extra chat-model call: the vector store embeds the question, and `insert` embeds each entity name. `createVectorContextRetriever` runs that path alone. To run several retrievers, an index included, and get each walk once, use `createKnowledgeGraphRetriever`; `retrieveWithReport` lists failures.
<!-- /steps -->

<details><summary>Source</summary>

`createKnowledgeGraphIndex`, the extractors, both stores, `knowledgeGraphTools`, `createVectorContextRetriever`, `createKnowledgeGraphRetriever` and `KnowledgeGraphError` are in `packages/core/src/knowledge-graph-index.ts`, with cases in `packages/core/src/knowledge-graph-index.test.ts` and `packages/core/src/knowledge-graph-retrievers.test.ts`. `GraphQueryClient` is in `packages/core/src/graph-question-answering.ts`.

</details>

## Check that it works

From the repository root, run the example with the test's stand-in model. This prints the result without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/knowledge-graph-index.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/knowledge-graph-index.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/knowledge-graph-index.test.ts --example -->
```text
inserted 2 triplets from 2 chunks
Ada Lovelace -[WORKED_WITH]-> Charles Babbage
Ada Lovelace -[WORKED_WITH]-> Charles Babbage | Charles Babbage -[DESIGNED]-> Analytical Engine
tools: knowledge_graph_retrieve, knowledge_graph_insert
```

The first walk follows one edge from Ada Lovelace; the second continues to the machine Babbage designed. For the assertions, omit `--example` and put `--test` before the test file.

## If something goes wrong

- **`KnowledgeGraphError` with code `invalid_option`:** an option has the wrong type or range, or is inherited rather than own, or a schema label is not 1 to 64 characters of `A-Z a-z 0-9` with single inner underscores.
- **`TypeError` such as `knowledgeGraphTools: insertTool must be true or false.`:** `insertTool`, `includeText` and `strict` take `true` or `false`; leave one out for its default.
- **`invalid_output`:** the model's reply was over 64,000 characters or not the requested JSON. The error names the chunk `index`, not the reply or document text.
- **`store_failed`:** the graph database call failed, or a label or relation was unsafe. The error holds no statement or parameter.
- **`store_failed` with `stage: "vector"`:** the entity vector store rejected the entities or its search failed. An insert's triplets stay written; retry it.
- **`aborted`:** the `signal` aborted; no later model or store call starts.

## Related

<!-- cards -->
- [Answer questions from a knowledge graph](answer-questions-from-a-knowledge-graph.md): ask Cypher questions of the graph you built.
- [Enrich documents with metadata](enrich-documents-with-metadata.md): model-extracted metadata before indexing.
- [Improve recall with query transforms](improve-recall-with-query-transforms.md): reshape the question before a vector search.
<!-- /cards -->
