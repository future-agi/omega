// Opening the store creates the schema and table it names, in one transaction under an advisory lock;
// each change is one INSERT into it; a queue opened again replays the rows it SELECTs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./client.ts";

test("the Postgres event store runs its SQL through the given client", async () => {
  const { statements, size } = await main();
  assert.deepEqual(statements.slice(0, 4), [
    `BEGIN; SELECT pg_advisory_xact_lock(hashtext('"ops"."queue_events"'));`,
    "SELECT payload_json::text AS",
    "SELECT payload_json::text AS",
    "INSERT INTO \"ops\".\"queue_events\""
  ]);
  assert.equal(size, 1);
});
