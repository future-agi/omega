import assert from "node:assert/strict";
import { test } from "node:test";
import { createGatewayIdentityStore, type IdentityLink } from "@omega/gateway";
import { main } from "./identity-store.ts";

test("a platform user has one link: linking again replaces it; unlink revokes it", async () => {
  const { resolved, otherPlatform, removed, afterUnlink, rows } = await main();
  assert.equal(resolved, "acct-ops");
  assert.equal(otherPlatform, undefined, "links are per platform");
  assert.equal(removed, true);
  assert.equal(afterUnlink, undefined);
  assert.deepEqual(rows, []);
});

test("linkedAt comes from now, and the store reads persistence on every call", () => {
  let rows: readonly IdentityLink[] = [];
  const persistence = { load: () => rows, save: (next: readonly IdentityLink[]) => { rows = next; } };
  const writer = createGatewayIdentityStore({ persistence, now: () => 1234 });
  const reader = createGatewayIdentityStore({ persistence });
  writer.link({ platform: "slack", platformUserId: "U1", accountId: "acct-1" });
  assert.equal(reader.resolve("slack", "U1"), "acct-1");
  assert.deepEqual(reader.links(), [{ platform: "slack", platformUserId: "U1", accountId: "acct-1", linkedAt: 1234 }]);
});
