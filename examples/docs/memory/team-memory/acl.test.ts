// Inheritance is opt-in; a later grant that omits `inherited` keeps the earlier flag; a revoke of
// the only inheritable right removes the reach; the principal's grant set shows the merge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./acl.ts";

test("ACL decisions, merges and revokes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const grants = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "alice read org:acme/team:eng/member:alice: allow (inherited from org:acme)",
    "alice write org:acme/team:eng: allow (granted on node)",
    "alice write org:acme/team:eng/member:alice: deny (no write grant for alice)",
    "bob read org:acme: deny (no read grant for bob)",
    "alice read org:acme/team:sales: allow (inherited from org:acme)",
    "alice read org:acme/team:sales: deny (no read grant for alice)"
  ]);
  const org = grants.find((grant) => grant.node === "org:acme");
  assert.deepEqual(org?.rights, ["consolidate"]);
  assert.equal(org?.inherited, true, "the merge kept inherited: true");
  const team = grants.find((grant) => grant.node === "org:acme/team:eng");
  assert.equal(team?.inherited, false);
});
