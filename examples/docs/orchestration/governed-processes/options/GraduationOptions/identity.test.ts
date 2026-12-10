// accountId is required; id defaults to a slug of the name and names the durable memory scope;
// ownerId is copied only when passed.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./identity.ts";

test("account, id and owner on the graduated spec", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.byDefault, { id: "nightly-report-writer", ownerId: undefined, memoryScope: "agent:nightly-report-writer" });
  assert.deepEqual(result.named, { id: "reports-v2", ownerId: "user:dana", memoryScope: "agent:reports-v2" });
  assert.equal(result.refused, "not_graduatable");
});
