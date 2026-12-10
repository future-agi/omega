// Run dispatch.ts on alert-plan.ts's plan, with the key-audit sink's outbox file in a temporary
// directory.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createA2AAgentCardTrustProviderRotationAlertDeliveryPlan } from "@omega/core";
import { mondayTuesday } from "./alert-plan-output.ts";
import { planOptions } from "./alert-plan.ts";
import { main as example } from "./dispatch.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-a2a-alerts-"));
  try {
    const outbox = join(dir, "a2a-alerts.jsonl");
    const plan = createA2AAgentCardTrustProviderRotationAlertDeliveryPlan(
      await mondayTuesday(),
      planOptions(outbox)
    );
    const dispatched = await example(plan);
    const lines = (await readFile(outbox, "utf8")).trim().split("\n");
    return { plan, ...dispatched, outbox: lines.map((line) => JSON.parse(line)) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
