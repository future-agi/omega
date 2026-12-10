// RuntimeContextManagerOptions.goalStack: offers the model the omega_subgoal tool and shows its open
// subgoals at the top of every request.
import { GoalStack, RuntimeContextManager } from "@omega/core";
import { readerApp } from "./reader.ts";

export async function main() {
  const goalStack = new GoalStack(); // (1)
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000
    },
    goalStack // (2)
  });
  const { app } = readerApp(contextManager);
  const result = await app.run("Read page 1, then summarise it.");
  return { result, openAfterRun: goalStack.depth() };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
