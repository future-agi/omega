// A recall with no budget uses defaultTokenBudget and fits one item; naming a budget overrides it;
// the injected clock stamps the grant and the pack; grantedBy authors the gate-local grant.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./budget-clock-granted-by.ts";

test("defaultTokenBudget, now and grantedBy", async () => {
  assert.deepEqual(await main(), {
    grant: { grantedBy: "ops-console", grantedAt: "2026-09-01T09:00:00.000Z" },
    small: { budget: 60, items: 1, packedAt: "2026-09-01T09:00:00.000Z" },
    large: { budget: 400, items: 2 }
  });
});
