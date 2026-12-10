// The Elasticsearch example against a stand-in HTTP server: the real driver and the real fetch
// client run unchanged. Two indices are created, records go in through _bulk as exact JSON text,
// and every write asks for refresh=true so the next read sees it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./elasticsearch.ts";
import { startSearchStandIn } from "./search-stand-in.ts";
import { main as output } from "./elasticsearch-output.ts";
import { http, liveSkip, printedBy } from "../m07/live-server.ts";

const PRINTED = ["9.00 Pager duty hands over at 09:00 every Monday."];
const LIVE_URL = process.env.OMEGA_TEST_ELASTIC_URL;

test("the example creates two indices, writes through _bulk, and recalls the handover rule", async (t) => {
  const server = await startSearchStandIn();
  t.after(() => server.close());
  t.mock.method(console, "log", () => {});
  const hits = await main({ elastic: { url: server.url } });

  assert.equal(hits[0]?.record.content, "Pager duty hands over at 09:00 every Monday.");
  assert.deepEqual([...server.indices.keys()], ["omega_memory_records", "omega_memory_vectors"]);
  const records = server.indices.get("omega_memory_records")!;
  assert.deepEqual(records.mappings, {
    properties: { recordId: { type: "keyword" }, document: { type: "text", index: false }, seq: { type: "integer" } }
  });
  const stored = records.docs.get(hits[0]!.record.id)!;
  assert.equal(stored.document, JSON.stringify(hits[0]!.record), "stored as its exact JSON text");
  const bulk = server.requests.filter((request) => request.path.endsWith("/_bulk"));
  assert.equal(bulk.length, 2);
  assert.ok(bulk.every((request) => request.headers["content-type"] === "application/x-ndjson"));
});

test("the output script prints the ranked hit", async (t) => {
  const { lines } = await printedBy(t, () => output());
  assert.deepEqual(lines, PRINTED);
});

// Live: start elasticsearch:8.15.3 as the Elasticsearch page shows, then
//       OMEGA_TEST_ELASTIC_URL=http://127.0.0.1:9200 node scripts/docs/run-snippets.mjs --only integrations/memory/m06/elasticsearch
test(
  "live: against a real Elasticsearch server the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_ELASTIC_URL", "elasticsearch:8.15.3 on port 9200, security off") },
  async (t) => {
    const url = LIVE_URL!.replace(/\/$/, "");
    const indices = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of indices) {
      const { status } = await http("HEAD", `${url}/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty cluster`);
    }
    t.after(async () => {
      for (const name of indices) await http("DELETE", `${url}/${name}`, undefined, [404]);
    });
    const { lines, result: hits } = await printedBy(t, () => main({ elastic: { url } }));
    assert.deepEqual(lines, PRINTED);
    for (const name of indices) assert.equal((await http("HEAD", `${url}/${name}`)).status, 200, `${name} was created`);
    assert.equal(hits[0]?.record.content, "Pager duty hands over at 09:00 every Monday.");
  }
);
