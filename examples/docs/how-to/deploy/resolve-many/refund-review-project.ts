// The `refund-review` fixture the resolve-many page runs against: one workflow with two parallel approval steps, no
// model and no money. `resolve-many.test.ts` writes the same project inline; `run-fixture.ts` writes it with this file.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const REFUND_POLICY = { tool: "refund_order", reason: "Refunds move money." } as const;

/** Write omega.studio.json and entry.ts for the `refund-review` entry into `dir`. */
export function writeRefundReviewProject(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "refund-review", kind: "workflow", module: "./entry.ts", export: "workflow" }]
  }));
  writeFileSync(join(dir, "entry.ts"), `
import {
  approvalStep, createOmega, defineWorkflow, InMemoryTraceSink,
  inputStep, outputStep, workflowEdge
} from "@omega/core";
const policy = ${JSON.stringify(REFUND_POLICY)};
const orders = [
  { node: "refund-a", orderId: "A-7", amountUsd: 30 },
  { node: "refund-b", orderId: "B-8", amountUsd: 40 }
];
export const workflow = defineWorkflow({
  id: "refund-review",
  name: "Review simulated refunds",
  steps: [
    inputStep("input"),
    ...orders.map(({ node, orderId, amountUsd }) => approvalStep(node, {
      approvalId: node, reason: policy.reason,
      config: { input: { tool: policy.tool, orderId, amountUsd } }
    })),
    outputStep("final", { config: { input: {
      reviews: orders.map(({ node }) => ({
        nodeId: node,
        approved: "{{nodes." + node + ".approved}}",
        reason: "{{nodes." + node + ".reason}}"
      }))
    } } })
  ],
  edges: orders.flatMap(({ node }) => [
    workflowEdge("input", node),
    ...[true, false].map((approved) => workflowEdge(node, "final", {
      id: node + "-" + approved,
      condition: { path: "output.approved", equals: approved }
    }))
  ])
});
export const app = createOmega({ trace: new InMemoryTraceSink() });
`);
}
