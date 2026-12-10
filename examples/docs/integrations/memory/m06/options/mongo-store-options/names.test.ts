// `database` is where every command runs; `collectionPrefix` names the two collections.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startMongoStandIn } from "../../mongodb-stand-in.ts";
import { main } from "./names.ts";

test("commands run in support_memory, against tier2_records", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  const records = await main({ port: server.port });
  assert.deepEqual(records.map((record) => record.content), ["Escalate outages to the on-call lead."]);
  assert.deepEqual([...server.databases.keys()], ["support_memory"]);
  assert.deepEqual([...server.databases.get("support_memory")!.keys()], ["tier2_records"]);
  const own = server.commands.filter((command) => command.name !== "hello");
  assert.ok(own.every((command) => command.database === "support_memory"));
});
