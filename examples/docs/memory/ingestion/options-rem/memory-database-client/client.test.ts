import assert from "node:assert/strict";
import { test } from "node:test";
import {
  databasePuller,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  type MemoryDatabaseClient
} from "@omega/memory";
import { main } from "./client.ts";

test("dialect and database build the source URI; columns fix the rendered order", async () => {
  assert.deepEqual(await main(), {
    named: {
      uri: "mysql://erp/erp.vendors",
      row: ["vendor_id: V-1", "name: Kestrel Logistics", "terms: net 30"]
    },
    unnamed: {
      uri: "mysql://default/erp.vendors",
      row: ["vendor_id: V-1", "terms: net 30", "name: Kestrel Logistics"]
    }
  });
});

test("the query's params reach the client; a result without a rows array fails the sync, reported on the receipt", async () => {
  const seen: unknown[] = [];
  const client: MemoryDatabaseClient = {
    dialect: "postgres",
    query: async (_sql, params) => {
      seen.push(params);
      return { rows: [{ id: 1, name: "Kestrel" }] };
    }
  };
  const spec = { feedId: "erp", binding: { scope: "org", orgId: "acme" }, actor: "sync" } as const;
  const queries = [{ name: "vendors", sql: "select * from vendors where id = $1", params: [1] }];
  const store = new InMemoryMemoryStore();
  const receipt = await ingestMemoryFeed(databasePuller({ client, queries }), spec, { store });
  assert.deepEqual(seen, [[1]]);
  assert.equal(receipt.pullerId, "database:postgres");
  const [record] = await store.list("org");
  const extra = (record?.metadata?.ingest as { extra: { dialect: string; rowCount: number } }).extra;
  assert.deepEqual([extra.dialect, extra.rowCount], ["postgres", 1]);

  const broken = { dialect: "mysql", query: () => ({ data: [] }) } as unknown as MemoryDatabaseClient;
  const failed = await ingestMemoryFeed(databasePuller({ client: broken, queries }), spec, { store: new InMemoryMemoryStore() });
  assert.equal(failed.ok, false);
  assert.equal(failed.failureCount, 1);
  assert.match(failed.warnings.join("\n"), /did not return a \{ rows: \[\.\.\.\] \} result set/);
});
