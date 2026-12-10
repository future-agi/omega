// Run alert-plan.ts on Monday's and Tuesday's checks of the FX desk's card (see days.ts).
import { createA2AAgentCardTrustProviderRotationHistory } from "@omega/core";
import { main as example } from "./alert-plan.ts";
import { days } from "./days.ts";
import { takeSnapshots } from "./history.ts";

/** The history the alert examples use: Monday passed, Tuesday failed after the key rotation. */
export async function mondayTuesday() {
  const [monday, tuesday] = await takeSnapshots(days());
  return createA2AAgentCardTrustProviderRotationHistory([monday!, tuesday!]);
}

export async function main() {
  return example(await mondayTuesday(), "/var/tmp/a2a-alerts.jsonl");
}

if (process.argv[1] === import.meta.filename) await main();
