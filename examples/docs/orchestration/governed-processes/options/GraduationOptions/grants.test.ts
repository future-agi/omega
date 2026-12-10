// A draft tool is not admitted, so granting it makes graduate() throw tool_not_admitted; with no
// grants the spec's allowlists are empty.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./grants.ts";

test("only admitted tools become grants", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.equal(result.admitted, false);
  assert.deepEqual(result.allowedTools, []);
  assert.deepEqual(result.allowedSkills, []);
  assert.equal(result.refused, "tool_not_admitted");
});
