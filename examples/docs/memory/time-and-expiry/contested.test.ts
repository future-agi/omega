import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./contested.ts";

test("an open decision keeps both facts in recall, flagged, until a person resolves it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { decision, resolved, whileOpen, afterResolve, systemRefused } = await main();
  assert.equal(decision.status, "open");
  assert.equal(decision.requiredAuthority, "operator", "a weaker source cannot retire a human-stated fact");
  assert.deepEqual(whileOpen, [
    "Refunds are approved by the support lead. contested=true",
    "Refunds are approved by the finance team. contested=true"
  ]);
  assert.equal(systemRefused, "MTEMP_DECISION_UNRESOLVED");
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.resolution?.verdict, "accept-incoming");
  assert.deepEqual(afterResolve, ["Refunds are approved by the finance team. contested=false"]);
});
