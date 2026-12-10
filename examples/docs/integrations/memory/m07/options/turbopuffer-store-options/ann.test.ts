// `exact` reads the admitted records' vectors ranked by id, `top_k` = the admitted count. `ann`
// ranks by the stored vector with `top_k: annLimit`, so only the nearest record keeps its semantic
// term.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeTurbopufferTransport } from "../../../../../../../packages/memory/src/backends/memory-turbopuffer-fake.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./ann.ts";

const BASE = "https://gcp-us-central1.turbopuffer.com";

test("retrievalMode and annLimit", async () => {
  const fake = createFakeTurbopufferTransport();
  const { result, calls } = await withServed(BASE, (method, path, body) => fake.request(method, path, body), () =>
    main(conceptEmbedder, { baseUrl: BASE, apiKey: "docs-example-key" })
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
  const vectorQueries = calls
    .filter((call) => /\/v2\/namespaces\/omega_memory_vectors_[0-9a-f]{16}\/query$/.test(call.path))
    .map((call) => call.body as { rank_by: unknown[]; top_k: number; filters?: unknown });
  const annQuery = vectorQueries.find((body) => body.rank_by[1] === "ANN");
  assert.equal(annQuery?.top_k, 1);
  const exactQuery = vectorQueries.find((body) => body.rank_by[0] === "id" && body.filters !== undefined);
  assert.equal(exactQuery?.top_k, 3, "exact asks for exactly the admitted records");
});
