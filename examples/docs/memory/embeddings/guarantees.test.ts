// The first search embeds the query and the one admitted record (never the other tenant's); the
// second embeds only its query; the exact lookup embeds nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./guarantees.ts";

test("the store calls the embedder once per side, only for admitted records, never for exact", async () => {
  assert.deepEqual(await main(), [
    { kind: "query", texts: ["refund rules"] },
    { kind: "document", texts: ["Acme refunds need a manager."] },
    { kind: "query", texts: ["refund owner"] }
  ]);
});
