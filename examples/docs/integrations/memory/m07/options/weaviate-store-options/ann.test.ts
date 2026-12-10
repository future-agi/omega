// `exact` reads the admitted records' vector objects with a filtered `Get`. `ann` sends one `Get`
// with `nearVector` and `limit: annLimit`, so only the nearest record keeps its semantic term.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWeaviateStandIn } from "../../weaviate-server.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { http, liveSkip } from "../../live-server.ts";
import { main } from "./ann.ts";

const EXACT = [
  "121.10 Invoices above 50,000 USD need a second signature.",
  "74.78 Bills are paid on the fifth of each month.",
  "3.50 The espresso machine is descaled every March."
];
const ANN = [
  "121.10 Invoices above 50,000 USD need a second signature.",
  "5.50 Bills are paid on the fifth of each month.",
  "3.50 The espresso machine is descaled every March."
];

test("retrievalMode and annLimit", async () => {
  const weaviate = createWeaviateStandIn();
  const { result, calls } = await withServed("http://127.0.0.1:8080", (m, p, b) => weaviate.handle(m, p, b), () =>
    main(conceptEmbedder, { url: "http://127.0.0.1:8080" })
  );
  assert.deepEqual(result.exact, EXACT);
  assert.deepEqual(result.ann, ANN);
  const nearQueries = calls.map((call) => String((call.body as { query?: string } | undefined)?.query ?? "")).filter((query) => query.includes("nearVector"));
  assert.equal(nearQueries.length, 1);
  assert.match(nearQueries[0]!, /OmegaMemoryVectors\(limit: 1, nearVector:/);
});

// Live: start semitechnologies/weaviate:1.27.1 as the Weaviate page shows, then
//       OMEGA_TEST_WEAVIATE_URL=http://127.0.0.1:8080 node scripts/docs/run-snippets.mjs --only weaviate-store-options/ann
test(
  "live: a real Weaviate nearVector search gives the semantic term to the annLimit nearest records only",
  { skip: liveSkip("OMEGA_TEST_WEAVIATE_URL", "semitechnologies/weaviate:1.27.1 on port 8080") },
  async (t) => {
    const url = process.env.OMEGA_TEST_WEAVIATE_URL!.replace(/\/$/, "");
    const classes = ["OmegaMemoryRecords", "OmegaMemoryVectors"];
    for (const name of classes) {
      const { status } = await http("GET", `${url}/v1/schema/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of classes) await http("DELETE", `${url}/v1/schema/${name}`, undefined, [400, 404]);
    });
    const result = await main(conceptEmbedder, { url });
    const aggregate = (await http("POST", `${url}/v1/graphql`, {
      query: "{ Aggregate { OmegaMemoryVectors { meta { count } } } }"
    })).json as { data: { Aggregate: { OmegaMemoryVectors: { meta: { count: number } }[] } } };
    assert.equal(aggregate.data.Aggregate.OmegaMemoryVectors[0]!.meta.count, 3, "one stored vector per record");
    assert.deepEqual(result.exact, EXACT);
    assert.deepEqual(result.ann, ANN, "only the nearest record keeps its semantic term");
  }
);
