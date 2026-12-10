import assert from "node:assert/strict";
import { test } from "node:test";
import { translate } from "./01-team.ts";
import { scriptedModel } from "./02-no-key.ts";

test("the check refuses the draft that drops {count}, and the team ends verified", async () => {
  const run = await translate(scriptedModel().provider);
  assert.equal(run.tree.verified, true);
  assert.ok(run.rejected.size > 0);
});
