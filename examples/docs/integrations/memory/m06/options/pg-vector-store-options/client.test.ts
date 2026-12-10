// An injected client receives every statement; `psql` is ignored when `client` is set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pgStandIn } from "../../pgvector-stand-in.ts";
import { main } from "./client.ts";

test("the store sends its statements through the injected client", async () => {
  const inner = pgStandIn();
  assert.deepEqual(await main(inner), ["CREATE", "INSERT"]);
  assert.equal(inner.records.get("omega_memory_records")?.size, 1);
});
