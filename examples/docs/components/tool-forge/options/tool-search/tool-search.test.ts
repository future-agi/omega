// Tool search: a query word weighs by how rare it is among the tools, a name match twice; limit caps the list;
// tool_search reads the catalog at call time, returns each match's description and schema, and loads exact names first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tool-search.ts";

test("ranking, limits and the tool_search tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines.slice(0, 2), [
    'searchTools("log errors"): [{"name":"count_errors","score":2.432},{"name":"fetch_log","score":1.41}]',
    'limit 1: [{"name":"count_errors","score":2.432}]'
  ]);
  const found = JSON.parse(lines[2]!.slice(lines[2]!.indexOf("): ") + 3));
  assert.equal(found.count, 1);
  assert.equal(found.results[0].name, "page_oncall");
  assert.deepEqual(found.results[0].inputSchema, {
    type: "object", properties: { message: { type: "string" } }
  });
  const loaded = JSON.parse(lines[3]!.slice(lines[3]!.indexOf("): ") + 3));
  assert.equal(loaded.results[0].name, "open_incident", "a tool added after creation is found");
});
