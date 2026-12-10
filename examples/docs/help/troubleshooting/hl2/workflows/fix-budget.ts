// A process killed on a budget breach ends with status "killed" and an error with code
// "budget_exceeded". Read both before you use the value, and set the budget from what a run costs.
import { isHarnessSdkError, type HarnessHandle } from "@omega/core";

export async function main(harness: HarnessHandle, maxCostUsd = 0.25) {
  const writer = harness.defineAgentProcess({
    name: "writer",
    budget: { maxCostUsd }, // (1)
    main: async (ctx) => {
      ctx.recordSpend({ costUsd: 0.04 });
      ctx.recordSpend({ costUsd: 0.04 });
      return "done";
    }
  });
  const result = await writer.start();
  if (isHarnessSdkError(result.error, "budget_exceeded")) { // (2)
    return `killed: ${result.error.message}`;
  }
  return `${result.record.status}: ${result.value}`;
}
