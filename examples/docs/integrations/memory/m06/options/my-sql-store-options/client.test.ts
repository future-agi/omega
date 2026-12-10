// An injected client carries every statement; `mysql` is ignored when `client` is set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { main } from "./client.ts";

test("the store sends every statement through the injected client", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  assert.deepEqual(await main(server.port), ["CREATE TABLE", "CREATE TABLE", "INSERT INTO"]);
});
