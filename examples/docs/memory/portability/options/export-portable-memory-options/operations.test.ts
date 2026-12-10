// The store export carries the whole log, including the history of a deleted record, and still
// verifies; the record export and an explicit empty list carry no operations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./operations.ts";

test("operations: the store's log by default, none for the record export, none when []", async () => {
  const { withLog, recordsOnly, noLog } = await main();

  assert.deepEqual(withLog.records, ["The on-call rota changes on Mondays."]);
  assert.deepEqual(withLog.operations, ["record.put", "record.put", "record.delete"]);
  assert.equal(withLog.ok, true, "a deleted record's put and delete are history, not orphans");
  assert.equal(withLog.holdsDeletedText, true, "a plain delete keeps the content in the log");

  assert.deepEqual(recordsOnly.operations, []);
  assert.equal(recordsOnly.ok, true);
  assert.equal(recordsOnly.holdsDeletedText, false);
  assert.deepEqual(noLog.operations, []);
  assert.equal(noLog.ok, true);
});
