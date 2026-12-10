# Query a knowledge graph with Cypher templates
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/cypher-sub-retrievers.ts applies-to=sdk -->

Add Cypher to a composed knowledge-graph retrieval. One retriever has a model write a read-only statement for the query; the other keeps the statement fixed and has the model fill in its parameters. Use the fixed form for a production graph where the questions are known.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md). The example imports `createTextToCypherRetriever`, `createCypherTemplateRetriever` and `createKnowledgeGraphRetriever` from the `@omega/core` root.
- Have a client with `run(statement, parameters)`, or `runRead` for a read transaction, as in [Answer questions from a knowledge graph](answer-questions-from-a-knowledge-graph.md).
- Give the client a database user that can only read what the model may see.

## Steps

<!-- steps -->
### Build the two retrievers

`createTextToCypherRetriever` has the model write one statement, checks it with `checkReadOnlyCypher`, runs it, and makes no answering call. `allowedOutputFields` picks the columns that go into each doc. `createCypherTemplateRetriever` takes a `cypherQuery` that names each parameter as `$name` and a `parameters` object that declares them. The model returns only those values: an undeclared key, a wrong type or a missing required value fails the retrieval before the database call, and an absent `optional` one is sent as `null`. The template must be one read-only statement, and it is refused at creation when it writes, names an undeclared `$name`, or leaves a declared one unused. A `$name` inside a string, a backtick name or a comment is not a parameter; the check reads comments and strings as `checkReadOnlyCypher` does, so a `//` comment ends at `\n` or `\r\n`, and a template with a `//` comment ended by a lone `\r`, U+2028, U+2029 or U+0085 is refused at creation as `unsupported_syntax`. Whitespace and blank lines around the template are dropped, so a multi-line template works; a comment or semicolon at either end is refused. Both retrievers write a row's cells the same way: a bigint becomes a number (or a string past 2^53) and a date an ISO string, at any depth, so the same row from either one gives the same doc and the composed retriever merges them.

<!-- include: examples/docs/how-to/retrieval/cypher-sub-retrievers.ts#L20-L30 -->
```ts
/** The retriever whose model writes the statement, and the one whose statement is fixed. */
export function createCypherRetrievers(client: GraphQueryClient, writer: ModelProvider, extractor: ModelProvider) {
  const generated = createTextToCypherRetriever({ client, model: writer, schema: COMPANY_SCHEMA, allowedOutputFields: ["name", "role"] });
  const templated = createCypherTemplateRetriever({
    client,
    model: extractor,
    cypherQuery: "MATCH (p:Person) WHERE p.name = $name RETURN p.name AS name, p.role AS role",
    parameters: { name: { type: "string", description: "The person's name" } },
  });
  return { generated, templated };
}
```

### Combine them

Both are knowledge-graph retrievers, so they go in the `retrievers` list of `createKnowledgeGraphRetriever` beside an index or a vector context retriever. Each row becomes one doc of `column: value` pairs, and equal docs merge once. A sub-retriever that fails is listed by `retrieveWithReport` and does not stop the others.

<!-- include: examples/docs/how-to/retrieval/cypher-sub-retrievers.ts#L32-L38 -->
```ts
/** Run both beside each other through one composed retriever and print the merged docs. */
export async function main(writer: ModelProvider, extractor: ModelProvider, query = "What does Ada do?") {
  const { generated, templated } = createCypherRetrievers(recordingGraph(), writer, extractor);
  const docs = await createKnowledgeGraphRetriever({ retrievers: [generated, templated] }).retrieve(query);
  for (const doc of docs) console.log(doc.pageContent);
  return docs;
}
```
<!-- /steps -->

<details><summary>Source</summary>

Both retrievers are in `packages/core/src/knowledge-graph-cypher-retrievers.ts`, with cases in `packages/core/src/knowledge-graph-cypher-retrievers.test.ts`.

</details>

## Check that it works

From the repository root, run the example with the test's stand-in models. This prints the result without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/cypher-sub-retrievers.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/cypher-sub-retrievers.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/cypher-sub-retrievers.test.ts --example -->
```text
name: Ada; role: engineer
name: Grace; role: admiral
```

The test also checks that a `DETACH DELETE` statement does not reach the client. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

A refused, failed or cancelled retriever rejects with a `KnowledgeGraphError` whose `code` is `retriever_failed` or `aborted`. It copies no statement, row, parameter or database message. Raise `maxAttempts` (at most 5) or sharpen the schema for the text-to-Cypher form; for the template form, make each parameter's `description` say what to extract.

## Related

<!-- cards -->
- [Answer questions from a knowledge graph](answer-questions-from-a-knowledge-graph.md): one question in, one grounded answer out.
- [Build a knowledge graph from documents](build-a-knowledge-graph-from-documents.md): the index and the retrievers these join.
<!-- /cards -->
