// AgentWorkflowCondition: what an edge tests on its source step's output. `path` picks a value from
// { output }; only the first of `exists`, `truthy` and `equals` that is set is tested; with none of
// them the value's truthiness decides; `not` inverts the result.
import { createOmega, decisionStep, defineWorkflow, inputStep, workflowEdge } from "@omega/core";
import type { AgentWorkflowCondition } from "@omega/core";

const conditions: Record<string, AgentWorkflowCondition> = {
  hasCoupon: { path: "output.coupon", exists: true }, // (1)
  noCoupon: { path: "output.coupon", exists: false },
  vip: { path: "output.vip", truthy: true },
  euro: { path: "output.currency", equals: "EUR" }, // (2)
  notEuro: { path: "output.currency", equals: "EUR", not: true },
  anyItems: { path: "output.items" }, // (3)
  quantityText: { path: "output.quantity", equals: "2" } // (4)
};

export async function main() {
  const targets = Object.keys(conditions);
  const flow = defineWorkflow({
    name: "Conditions",
    steps: [inputStep(), decisionStep("order"), ...targets.map((id) => decisionStep(id))],
    edges: [
      workflowEdge("input", "order"),
      ...targets.map((id) =>
        workflowEdge("order", id, { kind: "branch", condition: conditions[id]! }))
    ]
  });
  const order = { currency: "EUR", vip: 0, items: [], quantity: 2 };
  const run = await createOmega().runWorkflow(flow, order);
  return run.steps.map((step) => step.nodeId).filter((id) => targets.includes(id));
}

if (process.argv[1] === import.meta.filename) await main();
