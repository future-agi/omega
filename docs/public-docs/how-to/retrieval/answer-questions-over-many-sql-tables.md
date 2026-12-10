# Answer questions over many SQL tables
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/sql-table-retrieval.ts applies-to=sdk -->

Retrieve the tables a question needs, then write SQL from those tables only. Use it when the schema is too large for one prompt and `ask` fails with `schema_too_large`.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Read [Answer questions from a SQL database](answer-questions-from-a-sql-database.md) first. This page adds one step before its chain: choosing the tables.
- The check below uses an in-memory `node:sqlite` database and a scripted model, so it needs no key and no network.

## Steps

<!-- steps -->
### Build the engine

Pass the client (1) and a model provider (2). `topK` (3) is how many tables each question retrieves. `maxSchemaChars` (4) is the plain chain's limit: the whole schema would not fit, but the retrieved tables do. `tableContext` (5) says what a table holds. It is indexed with the table's name and columns.

<!-- include: examples/docs/how-to/retrieval/sql-table-retrieval.ts#L32-L42 -->
```ts
/** Build the engine over the large shop. */
export function createShopEngine(db: DatabaseSync, model: ModelProvider) {
  return createSqlTableRetrieverQueryEngine({
    client: sqliteClient(db), // (1)
    dialect: "sqlite",
    model, // (2)
    topK: 2, // (3) tables retrieved per question
    maxSchemaChars: 1_500, // (4) the whole schema would not fit; the retrieved tables do
    tableContext: { customers: "people who buy from the shop", orders: "what each customer bought" }, // (5)
  });
}
```

### Ask a question

The first `ask` reads the table names and columns once and builds a BM25 index over them. Each `ask` then retrieves `topK` tables for the question and runs the plain chain with `includeTables` set to them. It resolves to the plain chain's answer plus `tables`, the qualified names it used.

<!-- include: examples/docs/how-to/retrieval/sql-table-retrieval.ts#L44-L52 -->
```ts
/** Ask one question and print the retrieved tables, the statement and the answer. */
export async function main(model: ModelProvider, question = "Which customer has spent the most?") {
  const engine = createShopEngine(openLargeShop(), model);
  const result = await engine.ask(question);
  console.log(`tables: ${result.tables.join(", ")}`);
  console.log(`sql: ${result.sql}`);
  console.log(`answer: ${result.answer}`);
  return result;
}
```
<!-- /steps -->

<details><summary>Source</summary>

`createSqlTableRetrieverQueryEngine`, `createSqlTableIndex`, `readSqlTableSchemas` and `SqlTableRetrievalError` are in `packages/core/src/sql-table-retrieval.ts`.

</details>

## Table context

A table name and its columns are often all the index has to go on. Put what a table holds in words in `tableContext`, keyed by the qualified name (`schema.table` on Postgres, `table` on SQLite, ignoring case). It is used by the default index only. To build an index yourself, give each `SqlTableSchema` a `context` and call `createSqlTableIndex`.

## BM25 or your own vector store

By default the index is in-memory BM25: words in the question are matched with words in table names, columns and context, with no embeddings. Pass `store` to `createSqlTableIndex` to search by meaning instead. The index adds one document per table with `addDocuments` and retrieves with `similaritySearch(question, topK)`. Pass the index as `index` to the engine. Documents hold names, columns and context only, not row data.

## Let an agent look up tables

`sqlTableRetrievalTool(index)` returns a read-only tool, `sql_find_tables`, that takes `{ question }` and returns `{ tables }`, the qualified names, best first. Pair it with the SQL tools from [SQL databases](../../integrations/tools/sql.md) when an agent explores the database itself.

## What it does not do

- **It does not restrict access.** `includeTables` shapes the prompt only. A statement can still read any table the connection can see. Give the client a database role that can read only what the model may see.
- **It does not read rows to choose tables.** Retrieval sees names, columns and context only. Sample rows reach the model only through the plain chain's `sampleRows`, for the retrieved tables.

## Check that it works

From the repository root, run the example with the test's scripted model. This prints the output without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/sql-table-retrieval.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/sql-table-retrieval.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/sql-table-retrieval.test.ts --example -->
```text
tables: orders, customers
sql: SELECT c.name, SUM(o.total) AS spent FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.name ORDER BY spent DESC LIMIT 1
answer: Grace has spent the most: 99.
```

The test also checks that the SQL prompt names no warehouse table, and that the plain chain fails with `schema_too_large` on the same database. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

Failures are a `SqlTableRetrievalError` with a `code` and a `stage`; its message holds no question, table or column name, context, statement or row data. A `SqlQuestionError` from the plain chain, such as `schema_too_large`, `refused` or `aborted`, passes through untouched.

- **`invalid_option`:** an option or table entry is out of range, such as `topK` outside 1 to 50 or a duplicate table name. An `answer` other than true or false throws a `TypeError` instead.
- **`no_tables`:** the database has no tables, the question has no words, or the store returned nothing.
- **`too_large`:** the question is longer than `maxQuestionChars` (8,000 by default), or the database has more tables than `maxTables` (2,000 by default). No call is made for a long question. The default index reads at most 2,000 tables: for a larger catalog, call `readSqlTableSchemas` with a higher `maxTables`, build the index with `createSqlTableIndex` and pass it to the engine as `index`.
- **`schema_read_failed`:** the catalog could not be read. `errorCode` and `sqlState` say how; `timeout` means a catalog call ran past `timeoutMs`.
- **`store_failed`:** your vector store failed to index or search.
- **`aborted`:** the signal passed to `ask` fired before the next database, store or model call.
- **`schema_too_large` still:** the retrieved tables are too large together. Lower `topK` or `sampleRows`, or raise `maxSchemaChars`. The plain chain also fails with it when the database has more than 10,000 tables.

<details><summary>Source</summary>

The codes, stages and limits are in `packages/core/src/sql-table-retrieval.ts`, with their cases in `packages/core/src/sql-table-retrieval.test.ts`.

</details>

## Related

<!-- cards -->
- [Answer questions from a SQL database](answer-questions-from-a-sql-database.md): the plain chain this builds on.
- [SQL databases](../../integrations/tools/sql.md): the SQL tools for an agent that explores the database itself.
- [Combine keyword and vector search](hybrid-search.md): the same BM25-or-vectors choice for documents.
<!-- /cards -->
