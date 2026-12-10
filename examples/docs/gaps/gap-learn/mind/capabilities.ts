// Share capabilities between agents: a file plane keeps one version per id, the fittest, and
// recalls the fittest first; a second handle on the file reads what the first published.
import { join } from "node:path";
import { createFileCapabilityPlane, type MultiGoalCapability } from "@omega/core";

export async function main(dir: string) {
  const file = join(dir, "capabilities.json");
  const billing = createFileCapabilityPlane(file); // (1)
  const refundLimit = (name: string, payload: string, fitness: number): MultiGoalCapability =>
    ({ id: "refund-limit", goalId: "billing", name, payload, fitness });
  await billing.publish(refundLimit("refund limit check", "amount > 500", 0.6));
  await billing.publish(refundLimit("refund limit check v2", "amount >= 500", 0.9));
  await billing.publish(refundLimit("refund limit check v3", "amount > 50", 0.4)); // (2)
  await billing.publish({
    id: "order-lookup", goalId: "support", name: "order lookup fallback",
    payload: "call lookup_order when search_kb times out", fitness: 0.7
  });

  const support = createFileCapabilityPlane(file); // (3)
  for (const capability of await support.recall(5)) {
    console.log(`${capability.name} (${capability.goalId}, fitness ${capability.fitness})`);
  }
  return support.all();
}
