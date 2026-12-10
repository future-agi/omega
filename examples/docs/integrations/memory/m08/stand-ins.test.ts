// The stand-ins behind the M08 examples refuse what a real server refuses, so an example cannot pass
// by sending something the real backend would reject: an unknown statement, a table that was never
// created, an index the store did not provision. They are test plumbing, never shown on a page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conceptEmbedder } from "./stand-ins-embedder.ts";
import { parseCypherPrefix } from "./stand-ins-falkor.ts";
import { createCypherGraphStandIn } from "./stand-ins-graph.ts";
import { kuzuStandIn } from "./stand-ins-kuzu.ts";
import { s3VectorsIndexes, s3VectorsStandIn } from "./stand-ins-saas.ts";

test("the concept embedder maps synonyms onto the same axis", async () => {
  const embedder = conceptEmbedder();
  assert.equal(embedder.id, "concept-v1");
  assert.deepEqual(await embedder.embed("Invoices above 50,000 USD need a second signature."), [1, 1, 1]);
  assert.deepEqual(await embedder.embed("who must sign the big bills"), [1, 1, 1]);
});

test("the Cypher stand-in refuses a statement the drivers never send", async () => {
  await assert.rejects(createCypherGraphStandIn().run("MATCH (n) RETURN n"), /statement not understood/);
});

test("the FalkorDB stand-in reads the CYPHER parameter prefix exactly", () => {
  assert.deepEqual(parseCypherPrefix("CYPHER rid='cjE' seq=3 ids=['YQ','Yg'] MATCH (r:Record) RETURN r.rid"), {
    params: { rid: "cjE", seq: 3, ids: ["YQ", "Yg"] },
    query: "MATCH (r:Record) RETURN r.rid"
  });
});

test("the Kuzu stand-in refuses a table that was never created", async () => {
  const kuzu = kuzuStandIn();
  const response = await kuzu.fetch("http://127.0.0.1:8000/cypher", {
    method: "POST",
    body: JSON.stringify({ query: "MATCH (n:missing) RETURN n.id AS id ORDER BY n.seq SKIP 0 LIMIT 10" })
  });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { error: string }).error, /Table missing does not exist/);
});

test("the S3 Vectors fake answers 404 for an index nobody provisioned", async () => {
  const s3 = s3VectorsStandIn("https://s3vectors.us-east-1.api.aws", { vectorBucketName: "b", indexes: s3VectorsIndexes() });
  const response = await s3.fetch("https://s3vectors.us-east-1.api.aws/GetIndex", {
    method: "POST",
    body: JSON.stringify({ vectorBucketName: "b", indexName: "nobody-records" })
  });
  assert.equal(response.status, 404);
});
