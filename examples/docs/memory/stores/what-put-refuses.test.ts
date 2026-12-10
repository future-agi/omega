// Every malformed record is refused with a message naming the defect, and none is stored.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { main } from "./what-put-refuses.ts";

test("the full refusal message names the defect and the reason for refusing", async () => {
  await assert.rejects(
    new InMemoryMemoryStore().put({ scope: "workspace", content: "x", tags: [], importance: 0.5 }),
    { message: "Refusing to store a memory record the read path would reject (a workspace-scoped record must carry workspaceId). A record accepted on write and dropped on load is silent data loss." }
  );
});

test("put refuses each malformed record and stores none of them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines.length, 7);
  assert.equal(lines[0], "no importance: importance must be a number; the record does not survive a JSON round trip");
  assert.match(lines[1]!, /^NaN importance: .*importance must be finite/);
  assert.match(lines[2]!, /^no tags: .*tags must be an array/);
  assert.match(lines[3]!, /^workspace, no id: .*a workspace-scoped record must carry workspaceId/);
  assert.match(lines[4]!, /^user, no owner: .*a user-scoped record must carry ownerId/);
  assert.match(lines[5]!, /^bigint metadata: .*metadata\.n is a bigint/);
  assert.equal(lines[6], "records stored: 0");
});
