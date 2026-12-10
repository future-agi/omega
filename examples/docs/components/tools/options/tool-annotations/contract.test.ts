// Declarative annotations: a contract policy refuses the run before any model call on dataClasses and
// risk, and accepts it when evidence.required and approval satisfy the policy. Every annotation is
// kept on the tool result's metadata; none of them reaches the vendor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { chargeCard, main } from "./contract.ts";

const MODEL = "openai:gpt-4o-mini";
const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "charge_card", arguments: { amountUsd: 20 } }] }),
  replyExchange(MODEL, { id: "02", text: "Charged $20." })
];

test("a denied data class or a risk over maxRisk fails the run before any model call", async () => {
  await assert.rejects(
    withReplay({ exchanges: [] }, () => main({ deniedDataClasses: ["payment-card"] })),
    /policy\.data_class_denied \$\.permissions\.dataClasses: Denied data classes are present: payment-card\./
  );
  await assert.rejects(
    withReplay({ exchanges: [] }, () => main({ maxRisk: "medium" })),
    /Maximum tool risk 'high' exceeds policy maximum 'medium'\./
  );
});

test("evidence.required and an approval policy satisfy the matching policy checks", async () => {
  const { result, requests } = await withReplay(
    { exchanges: RECORDED },
    () => main({ requireEvidenceAtOrAbove: "high", requireApprovalAtOrAbove: "high" })
  );
  assert.deepEqual(result.toolResults[0]!.content, { charged: 20 });
  assert.deepEqual(result.toolResults[0]!.metadata?.annotations, JSON.parse(JSON.stringify(chargeCard.annotations)));
  const metadata = result.toolResults[0]!.metadata?.annotations as Record<string, unknown>;
  assert.deepEqual(metadata.provenance, { kind: "local", source: "billing-service", version: "3.2" });
  const sent = (requests[0]!.body.tools as Record<string, unknown>[])[0]!;
  assert.deepEqual(Object.keys(sent).sort(), ["description", "name", "parameters", "strict", "type"]);
  assert.equal(JSON.stringify(requests[0]!.body).includes("billing-service"), false, "no annotation is sent");
});
