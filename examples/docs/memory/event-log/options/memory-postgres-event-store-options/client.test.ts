import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./client.ts";

test("a custom client receives every statement and replays the stored payloads", async () => {
  const { statements, replayed, verified, anchor } = await main();
  assert.deepEqual(statements, [
    // first open: create, load the events, read the anchor (for the chain check and for the load report)
    "CREATE SCHEMA IF",
    "SELECT payload_json::text AS",
    "SELECT anchor_json::text AS",
    "SELECT anchor_json::text AS",
    // the append: the event row, then the anchor row with the new chain head
    "INSERT INTO \"public\".\"omega_memory_events\"",
    "INSERT INTO \"public\".\"omega_memory_events_anchor\"",
    // second open: the same create, load and anchor reads
    "CREATE SCHEMA IF",
    "SELECT payload_json::text AS",
    "SELECT anchor_json::text AS",
    "SELECT anchor_json::text AS"
  ]);
  assert.equal(replayed, 1, "the second log reloads the event from the client");
  assert.equal(verified, true, "the reloaded chain verifies");
  assert.equal(anchor, "ok", "the stored anchor matches the reloaded head");
});
