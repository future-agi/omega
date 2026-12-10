// name is the role, duty and scopes are recorded on the member's process, assign ignores capacity,
// and rebalance moves work until every member is within its capacity.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./member.ts";

test("SocietyMemberDefinition fields", async () => {
  const { root, ...result } = await main();
  rmSync(root, { recursive: true, force: true });
  assert.deepEqual(result, {
    identity: { role: "implementer", duty: "make the change", permissions: ["repo:write"] },
    capacities: ["implementer=1", "critic=2"],
    before: ["implementer=3", "critic=0"],
    moved: 2,
    after: ["implementer=1", "critic=2"]
  });
});
