import assert from "node:assert/strict";
import { test } from "node:test";
import { createTenantAdmission, createTenantLeaseManager, createTenantLeaseSqliteStore } from "@omega/core";
import { main } from "./on-demand-and-decisions.ts";

test("an assigned-only node takes nothing on its own, and every decision reaches onDecision", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "node-b, acme (held by node-a): not_holder",
    "node-b, globex (free): not_holder",
    "decision: node-a acme true",
    "decision: node-b acme false (not_assigned)",
    "decision: node-b globex false (not_assigned)"
  ]);
});

test("on demand, a tenant held elsewhere is refused with lease_held and the reason held_elsewhere", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const reasons: (string | undefined)[] = [];
  const a = createTenantAdmission({ manager: createTenantLeaseManager({ store, ownerId: "node-a" }) });
  const b = createTenantAdmission({
    manager: createTenantLeaseManager({ store, ownerId: "node-b" }),
    onDecision: (decision) => {
      reasons.push(decision.reason);
      throw new Error("a broken observer");
    }
  });
  a.admit("acme");
  assert.equal(b.tryAdmit("acme"), undefined);
  assert.throws(() => b.admit("acme"), { code: "lease_held", currentOwnerId: "node-a" });
  assert.equal(b.admit("globex").token, 1, "a throwing observer changes nothing");
  assert.deepEqual(reasons, ["held_elsewhere", "held_elsewhere", undefined]);
  store.close();
});
