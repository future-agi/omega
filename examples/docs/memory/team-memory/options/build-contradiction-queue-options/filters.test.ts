// Two briefs by default (one per scope); scopes narrows to one; a 0.9 overlap floor finds none; a
// record marked supersededBy is skipped unless skipSuperseded is false; maxBriefs caps a build.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./filters.ts";

test("contradiction queue filters", async () => {
  assert.deepEqual(await main(), { everything: 2, orgOnly: 1, strict: 0, withSuperseded: 4, firstOnly: 1 });
});
