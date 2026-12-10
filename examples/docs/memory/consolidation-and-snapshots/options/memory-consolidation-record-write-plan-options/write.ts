// MemoryConsolidationRecordWritePlanOptions: one governed record write, planned so it goes through
// the receipt and apply path. `recordId` and `recordCreatedAt` fill what the input leaves out.
import { createMemoryConsolidationPlanForRecordWrite } from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { bundle } = await duplicateStore();
  const input = {
    kind: "semantic" as const,
    scope: "workspace" as const,
    workspaceId: "acme",
    content: "Refund approvals over 500 EUR go to finance.",
    tags: ["policy"],
    importance: 0.9
  };
  const defaults = createMemoryConsolidationPlanForRecordWrite(bundle, input, {
    now: "2026-09-25T02:00:00.000Z"
  });
  const named = createMemoryConsolidationPlanForRecordWrite(bundle, input, {
    now: "2026-09-25T02:00:00.000Z",
    recordId: "mem_refund_policy", // (1)
    recordCreatedAt: "2026-09-01T00:00:00.000Z", // (2)
    reason: "policy approved by finance"
  });
  return {
    defaultId: defaults.record.id.replace(/_[0-9a-f]+$/, "_<fingerprint>"),
    defaultCreatedAt: defaults.record.createdAt,
    named: { id: named.record.id, createdAt: named.record.createdAt },
    actions: named.plan.actions.map((action) => action.kind), // (3)
    status: named.plan.status
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
