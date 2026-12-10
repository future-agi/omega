import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cascade-links.ts";

test("cascadeLinks removes referencing links; false leaves them and the receipt is not verified", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { cascaded, dangling, linksLeft } = await main();

  assert.equal(cascaded.cascadedLinkIds.length, 1);
  assert.deepEqual(cascaded.danglingLinkIds, []);
  assert.equal(cascaded.verified, true);

  // With cascadeLinks: false the record is still deleted, but the link survives and verification fails.
  assert.equal(dangling.deleted, true);
  assert.deepEqual(dangling.cascadedLinkIds, []);
  assert.equal(dangling.danglingLinkIds.length, 1);
  assert.equal(dangling.verified, false);
  assert.deepEqual(linksLeft.map((link) => link.id), dangling.danglingLinkIds);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "default: deleted true, links removed 1, links left 0, verified true",
    "cascadeLinks: false: deleted true, links removed 0, links left 1, verified false"
  ]);
});
