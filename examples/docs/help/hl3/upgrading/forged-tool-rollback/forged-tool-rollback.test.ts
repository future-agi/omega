// The upgrade pair for "rollback says what it did":
// VersionedFileForgedToolStore.rollback returns a ForgedToolRollback ({ record, rolledBack, tested, failedTests })
// instead of the record, after running the target version's stored tests. before.ts reads the record off the
// result and gets undefined; after.ts reads result.record, checks rolledBack, and saves a test with each version.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

test("before.ts: the result is no longer the record, so its description reads undefined", async () => {
  assert.deepEqual(await before(), { description: undefined, current: 1 });
});

test("after.ts: the record is on result.record, and the rollback ran v1's stored test first", async () => {
  assert.deepEqual(await after(), { description: "v1", tested: true, current: 1 });
});
