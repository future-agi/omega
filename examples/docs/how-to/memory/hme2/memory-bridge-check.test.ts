// Pins what the check script prints, so the page's output block and this test fail together, and
// checks the store behind the bridge: nothing crossed from one tenant to the other.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./memory-bridge-check.ts";

test("one store, two orgs: members of one org share org memory; no tenant reaches another", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { replies, records } = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "alice stores a user note: 200 stored",
    "dan stores a user note: 200 stored",
    "alice stores an org rule: 200 stored",
    'dan searches user memory: 200 ["Dan prefers refund updates by phone."]',
    "dan lists org memory: 200 []",
    'alice lists org memory: 200 ["Acme refunds purchases within 30 days."]',
    'bob searches org memory: 200 ["Acme refunds purchases within 30 days."]',
    "bob deletes alice's org rule: 404 no such memory for this caller",
    "dan deletes alice's note: 404 no such memory for this caller",
    'alice deletes her note: 200 {"deleted":true}',
    'alice searches workspace memory: 400 scope "workspace" needs the caller\'s workspaceId',
    "alice stores a global note: 400 scope must be user, org or workspace",
    "a caller with no token: 401 unknown caller"
  ]);
  assert.equal(replies.length, 13);

  // What is left in the store: dan's note and alice's org rule, each bound to its organization
  // and scope's tenant id, with its writer in metadata.
  const left = records
    .map((r) => [r.scope, r.ownerId, r.orgId, r.metadata?.writtenBy, r.content])
    .sort();
  assert.deepEqual(left, [
    ["org", undefined, "acme", "alice", "Acme refunds purchases within 30 days."],
    ["user", "dan", "globex", "dan", "Dan prefers refund updates by phone."]
  ]);
});
