import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";
import { approve, main } from "./promotion.ts";

test("the resolver decides the tier on every read, and gates new promotions", async () => {
  const { promoted, afterRevoke, again } = await main();
  assert.equal(promoted, "durable");
  assert.equal(afterRevoke, "unverified", "revoking the decision demotes the memory");
  assert.equal(again, "MEV_DECISION_NOT_EFFECTIVE");
});

test("without the option every valid decision stays effective; a throwing resolver fails closed", () => {
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const producer = { id: "desk", source: "user" } as const;
  for (const [options, expected] of [
    [{}, "durable"],
    [{ isPromotionDecisionEffective: () => { throw new Error("ledger offline"); } }, "unverified"]
  ] as const) {
    const log = createMemoryEventLog({ ...options, now: () => "2026-09-25T00:00:00.000Z" });
    const claim = log.append({ kind: "claim", scope, producer, content: { text: "x" } });
    const decision = approve(claim.id);
    if (expected === "durable") {
      log.append({ kind: "promote", scope, producer, targetEventId: claim.id, promotionDecision: decision });
    } else {
      assert.throws(
        () => log.append({ kind: "promote", scope, producer, targetEventId: claim.id, promotionDecision: decision }),
        { code: "MEV_DECISION_NOT_EFFECTIVE" }
      );
    }
    assert.equal(log.effectiveTier(claim.id), expected);
  }
});
