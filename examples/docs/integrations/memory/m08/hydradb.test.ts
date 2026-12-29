// The example runs as written, through the store's own HTTP client, against an in-process stand-in
// for HydraDB's query API (CI starts no HydraDB). The records land as nodes holding their exact JSON,
// and the graph leg reaches the launch record through "Project Atlas".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./hydradb.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";
import { hydraDbQueryApiFetch } from "./stand-ins-hydradb.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example stores nodes and the graph leg reaches the second record", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = hydraDbQueryApiFetch();
  const hits = await withGlobalFetch(server.fetch, () => main());
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[0]),
    pageOutputAfter(
      "docs/public-docs/integrations/memory/hydradb.md",
      "examples/docs/integrations/memory/m08/hydradb.ts",
    ),
    "prints what the page shows",
  );

  assert.deepEqual(
    hits.map((hit) => hit.record.content),
    ["Priya Raman leads Project Atlas.", "Project Atlas ships to customers in October."],
  );
  assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[0]),
    ["9.50 Priya Raman leads Project Atlas.", "2.80 Project Atlas ships to customers in October."],
  );

  assert.ok(
    server.requests.every(
      (request) => request.url === "http://127.0.0.1:8443/v1/graphs/default/query",
    ),
  );
  assert.equal(server.records.length, 3);
  for (const node of server.records) {
    assert.equal(node.prefix, "omega_memory");
    assert.equal(
      node.rec,
      JSON.stringify(JSON.parse(node.rec)),
      "the record is one exact JSON string",
    );
  }
});
