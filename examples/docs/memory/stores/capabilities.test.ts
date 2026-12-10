// Pins the capability lines the page shows, and that describe() touches no file.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { main } from "./capabilities.ts";

test("each store reports its capabilities", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const stores = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "InMemoryMemoryStore (memory): sharedBlocks, operationLog, restorableSnapshots",
    "FileMemoryStore (file): sharedBlocks, operationLog, restorableSnapshots",
    "SqliteMemoryStore (sqlite): sharedBlocks, operationLog, restorableSnapshots, transactions",
    "SqliteVectorMemoryStore (vector): vectorSearch"
  ]);
  assert.equal(stores.InMemoryMemoryStore.keywordSearch, true);
  assert.equal(existsSync("memory.json"), false, "describe() does not create the file");
});
