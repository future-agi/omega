// No limit keeps every content event of every visible scope; perScopeLimit keeps the newest N of each
// scope, in log order; a scope id that is not visible contributes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./per-scope-limit.ts";

test("perScopeLimit keeps the most recent candidates of each visible scope", async () => {
  assert.deepEqual(await main(), {
    all: ["ops note 1", "ops note 2", "ops note 3", "sales note 1"],
    latestTwo: ["ops note 2", "ops note 3", "sales note 1"],
    opsOnly: ["ops note 1", "ops note 2", "ops note 3"]
  });
});
