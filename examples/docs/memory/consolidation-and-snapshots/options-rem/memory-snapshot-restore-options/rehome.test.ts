import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rehome.ts";

test("a restore that moves a record to another organization is refused, and done and audited with allowOrgRehome and an actor", async () => {
  const { refused, orgIds, audit } = await main();
  assert.equal(refused, "MEMORY_SNAPSHOT_ORG_REHOME");
  assert.deepEqual(orgIds, ["globex"]);
  const { moves, ...rest } = audit as { moves: Array<{ recordIds: string[] }> };
  assert.deepEqual(rest, { actorUserId: "platform-admin", count: 1 });
  assert.equal(moves.length, 1);
  assert.deepEqual({ ...moves[0], recordIds: moves[0]!.recordIds.length }, { fromOrgId: "acme", toOrgId: "globex", count: 1, recordIds: 1 });
});
