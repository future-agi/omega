// The Mochow example runs against the in-process Mochow emulator that ships beside the driver
// (built into packages/memory/dist, not exported), with the two tables provisioned. The store's
// real fetch client builds every request; `serve` routes them to the emulator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, MochowMemoryStore } from "@omega/memory";
import { main } from "./mochow.ts";
import { MOCHOW_URL, mochowDatabase } from "./mochow-tables.ts";
import { withEnv, withServed } from "./wire.ts";
import { pageOutputAfter } from "../live-output.ts";

const ENV = {
  MOCHOW_BASE_URL: MOCHOW_URL,
  MOCHOW_ACCOUNT: "root",
  MOCHOW_API_KEY: "docs-example-key",
  MOCHOW_DATABASE: "omega"
};

test("the example recalls the invoice rule from the records table", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const database = mochowDatabase();
  const { result: hits, calls } = await withEnv(ENV, () =>
    withServed(MOCHOW_URL, (method, path, body) => database.request(method, path, body), () => main())
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), pageOutputAfter("docs/public-docs/integrations/memory/mochow.md", "examples/docs/integrations/memory/m07/mochow.ts"), "prints what the page shows");
  assert.deepEqual(hits.map((hit) => hit.record.content), ["Invoices above 50,000 USD need a second signature."]);
  assert.deepEqual(calls.slice(0, 2).map((call) => `${call.path} ${(call.body as { table: string }).table}`), [
    "/v1/table?desc omega_memory_records",
    "/v1/table?desc omega_memory_vectors"
  ]);
  for (const call of calls) {
    assert.equal(call.headers.authorization, "Bearer account=root&api_key=docs-example-key");
    assert.equal((call.body as { database: string }).database, "omega");
  }
  const rows = [...database.rows("omega_memory_records").values()];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(String(row.record), JSON.stringify(JSON.parse(String(row.record))), "the record rides as its exact JSON text");
    assert.equal("vector" in row, false, "the records table declares no vector field, so rows carry none");
  }
});

test("missing variables stop the example before any request", async () => {
  await assert.rejects(
    withEnv({ MOCHOW_BASE_URL: "", MOCHOW_ACCOUNT: "", MOCHOW_API_KEY: "", MOCHOW_DATABASE: "" }, () => main()),
    /Set MOCHOW_BASE_URL, MOCHOW_ACCOUNT, MOCHOW_API_KEY and MOCHOW_DATABASE/
  );
});

test("scores match the in-process store for the same records and query", async (t) => {
  t.mock.method(console, "log", () => {});
  const database = mochowDatabase();
  const { result: hits } = await withEnv(ENV, () =>
    withServed(MOCHOW_URL, (method, path, body) => database.request(method, path, body), () => main())
  );
  const local = new InMemoryMemoryStore();
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.9, content: "Invoices above 50,000 USD need a second signature." });
  await local.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.4, content: "The espresso machine is descaled every March." });
  const expected = await local.search({ text: "Which invoices need a second signature?", scopes: ["workspace"], workspaceId: "acme" });
  assert.deepEqual(hits.map((hit) => [hit.score.toFixed(2), hit.reason]), expected.map((hit) => [hit.score.toFixed(2), hit.reason]));
});

test("what the store declares", async () => {
  const store = await MochowMemoryStore.open({ client: mochowDatabase(), database: "omega" });
  const described = store.describe();
  assert.equal(described.retrievalMode, "exact");
  assert.equal(described.capabilities.vectorSearch, true);
  assert.equal(described.capabilities.operationLog, false);
  assert.equal(described.capabilities.sharedBlocks, false);
  assert.equal(described.capabilities.versionedSnapshots, false);
});
