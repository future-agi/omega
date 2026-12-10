// The example runs as written, through the store's own fetch client, against an in-process stand-in
// for the Kuzu API server's `POST /cypher` (CI starts no Kuzu). open() creates the two node tables,
// each record is a row holding its exact JSON, and the graph leg reaches the launch record through
// "Project Atlas".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./kuzu.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";
import { kuzuStandIn } from "./stand-ins-kuzu.ts";
import { pageOutputAfter } from "../live-output.ts";

test("the example creates the tables and the graph leg reaches the second record", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = kuzuStandIn();
  const hits = await withGlobalFetch(server.fetch, () => main());
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/kuzu.md", "examples/docs/integrations/memory/m08/kuzu.ts"), "prints what the page shows");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "9.50 Priya Raman leads Project Atlas.",
    "2.80 Project Atlas ships to customers in October."
  ]);
  assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
  assert.ok(server.requests.every((request) => request.url === "http://127.0.0.1:8000/cypher"));
  assert.deepEqual([...server.tables.keys()], ["omega_memory_records", "omega_memory_vectors"]);
  const rows = [...server.tables.get("omega_memory_records")!.values()];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const text = String(row.record);
    assert.equal(text, JSON.stringify(JSON.parse(text)), "the record is one exact JSON string");
  }
});
