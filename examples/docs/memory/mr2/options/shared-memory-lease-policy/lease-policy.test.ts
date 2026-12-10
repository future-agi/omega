import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lease-policy.ts";

test("every policy switch moves exactly the check it governs", async (t) => {
  t.mock.method(console, "log", () => {});
  const cases = await main();
  assert.deepEqual(cases, {
    // An expired lease and an unknown ref fail by default.
    "defaults": "failed (active, refs)",
    "requireActive and requireKnownRefs off": "passed",
    "requiredPermissions [cite]": "failed (permissions)",
    "allowedScopes [workspace]": "failed (refs)",
    "deniedRecordIds": "failed (refs)",
    "allowedRecordIds []": "failed (refs)",
    "deniedBlockIds": "failed (refs)",
    "allowedBlockIds [rules]": "passed",
    "maxRefs 2": "failed (refs)",
    "write_back to a read-only block": "failed (refs)",
    "blockWritesRequireWritable off": "passed",
    // metadata is carried with the policy and never read.
    "metadata only": "passed",
    "holder without an agent": "failed (holder, refs)",
    "requireHolderAgent and requireBlockAttachment off": "passed"
  });
});
