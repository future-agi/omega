// `exact` reads the vector of every admitted record with `/vectors/fetch`. `ann` sends one `/query`
// with `topK: annLimit`, so only the nearest record keeps its semantic term. A `vectorDimensions`
// that contradicts the index refuses to open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePineconeTransport } from "../../../../../../../packages/memory/src/backends/memory-pinecone-fake.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./ann.ts";

const HOST = "https://omega-docs-abc123.svc.aped-4627-b74a.pinecone.io";

test("retrievalMode, annLimit and vectorDimensions", async () => {
  const fake = createFakePineconeTransport({ dimension: 4 });
  const { result, calls } = await withServed(HOST, (method, path, body) => fake.request(method, path, body), () =>
    main(conceptEmbedder, { host: HOST, apiKey: "docs-example-key" })
  );
  assert.deepEqual(result.exact, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "74.78 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);
  // annLimit: 1 keeps the semantic term of the nearest record only; the bills rule falls back to
  // its keyword score.
  assert.deepEqual(result.ann, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "5.50 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);

  const queries = calls.filter((call) => call.path === "/query");
  assert.equal(queries.length, 1, "only the ann store asks Pinecone to rank");
  assert.equal((queries[0]!.body as { topK: number }).topK, 1);
  assert.ok(calls.some((call) => call.path.startsWith("/vectors/fetch?namespace=omega_memory_vectors")));

  assert.match(result.refused, /configured vectorDimensions 1536 contradicts the index's actual dimension 4/);
});
