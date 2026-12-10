// `exact` gets the admitted rows by id with the space filter. `ann` sends one `query` with
// `n_results: annLimit` and the same filters, so only the nearest record keeps its semantic term.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createChromaStandIn } from "../../chroma-server.ts";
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
  const chroma = createChromaStandIn();
  const { result, calls } = await withServed("http://127.0.0.1:8000", (m, p, b) => chroma.handle(m, p, b), () =>
    main(conceptEmbedder, { url: "http://127.0.0.1:8000" })
  );
  assert.deepEqual(result.exact, EXACT);
  assert.deepEqual(result.ann, ANN);
  const queries = calls.filter((call) => call.path.endsWith("/query"));
  assert.equal(queries.length, 1);
  const body = queries[0]!.body as { n_results: number; where: unknown; ids: string[] };
  assert.equal(body.n_results, 1);
  assert.deepEqual(body.where, { embedder_id: "concept-v1" });
  assert.equal(body.ids.length, 3, "the admitted ids are pushed down");
});

// Live: docker run -d --name omega-chroma -p 8000:8000 chromadb/chroma:1.0.15
//       OMEGA_TEST_CHROMA_URL=http://127.0.0.1:8000 node scripts/docs/run-snippets.mjs --only chroma-store-options/ann
test(
  "live: a real Chroma HNSW query gives the semantic term to the annLimit nearest records only",
  { skip: liveSkip("OMEGA_TEST_CHROMA_URL", "docker run -p 8000:8000 chromadb/chroma:1.0.15") },
  async (t) => {
    const url = process.env.OMEGA_TEST_CHROMA_URL!.replace(/\/$/, "");
    const base = `${url}/api/v2/tenants/default_tenant/databases/default_database/collections`;
    const names = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of names) {
      const { status } = await http("GET", `${base}/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty server`);
    }
    t.after(async () => {
      for (const name of names) await http("DELETE", `${base}/${name}`, undefined, [404]);
    });
    const result = await main(conceptEmbedder, { url });
    const vectors = (await http("GET", `${base}/omega_memory_vectors`)).json as { id: string };
    const count = (await http("GET", `${base}/${vectors.id}/count`)).json;
    assert.equal(count, 3, "one stored vector per record");
    assert.deepEqual(result.exact, EXACT);
    assert.deepEqual(result.ann, ANN, "only the nearest record keeps its semantic term");
  }
);
