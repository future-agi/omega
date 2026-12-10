// `exact` scans the whole vectors namespace with `/range` and keeps the admitted records. `ann`
// sends one `/query` with `topK: annLimit` and an `embedder_id` filter, so only the nearest record
// keeps its semantic term. The shipped Upstash emulator has no `/query` route, so this test answers
// it: cosine over the namespace's stored vectors, filtered on `embedder_id`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeUpstashVectorIndex } from "../../../../../../../packages/memory/src/backends/memory-upstash-vector-fake.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./ann.ts";

const INDEX_URL = "https://omega-docs-12345-us1-vector.upstash.io";

function cosine(a: readonly number[], b: readonly number[]): number {
  const dot = a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
  const norm = (v: readonly number[]) => Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
  return dot / (norm(a) * norm(b) || 1);
}

test("retrievalMode and annLimit", async () => {
  const index = createFakeUpstashVectorIndex({ dimension: 4 });
  const handler = (method: string, path: string, body: unknown) => {
    const query = /^\/query\/(.+)$/.exec(path);
    if (method !== "POST" || query === null) return index.client.request(method, path, body);
    const { vector, topK, filter } = body as { vector: number[]; topK: number; filter: string };
    const space = /^embedder_id = '(.*)'$/.exec(filter)?.[1];
    const rows = [...index.namespace(query[1]!).entries()]
      .filter(([, row]) => row.metadata?.embedder_id === space)
      .map(([id, row]) => ({ id, score: cosine(vector, row.vector), metadata: row.metadata }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
    return { result: rows };
  };
  const { result, calls } = await withServed(INDEX_URL, handler, () =>
    main(conceptEmbedder, { url: INDEX_URL, token: "docs-example-token" })
  );
  assert.deepEqual(result.exact, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "74.78 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);
  assert.deepEqual(result.ann, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "5.50 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);
  const queries = calls.filter((call) => call.path === "/query/omega_memory_vectors");
  assert.equal(queries.length, 1);
  assert.deepEqual(
    { topK: (queries[0]!.body as { topK: number }).topK, filter: (queries[0]!.body as { filter: string }).filter },
    { topK: 1, filter: "embedder_id = 'concept-v1'" }
  );
});
