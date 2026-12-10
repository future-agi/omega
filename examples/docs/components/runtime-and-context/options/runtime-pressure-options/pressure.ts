// RuntimePressureOptions: how many turns the pressure read looks back over, and what counts as
// progress. The runtime calls observeTurn once per tool turn, with the values `turn` fills here.
import { RuntimePressure, type PressureObserveInput } from "@omega/core";

export function turn(index: number, failed: boolean, repeated: boolean, progress: number): PressureObserveInput {
  const used = (index + 1) / 10; // a run with maxTurns 10
  return {
    failed,
    progressDelta: progress,
    repeatedAction: repeated,
    turnBudgetConsumed: used,
    remainingBudget: 1 - used,
    clockConsumed: 0,
    blockers: failed ? 0.4 : 0.1,
    contextHeadroom: 0.6,
    novelty: 0.4,
    openScope: 0.4,
    relevantRecallHits: 0.3,
    relevantTools: 0.4,
    similarTaskSuccess: 0.3,
    complexity: 0.6
  };
}

// Two turns that worked, then one that failed.
const RUN = [turn(0, false, false, 0.6), turn(1, false, false, 0.6), turn(2, true, false, 0)];

const regimes = (pressure: RuntimePressure, turns = RUN) =>
  turns.map((t) => pressure.observeTurn(t).policy.regime).join(", ");

export function main() {
  const strict = new RuntimePressure({ lowProgressThreshold: 0.5 }); // (1)
  const slow = [0.3, 0.3].map((p, i) => strict.observeTurn(turn(i, false, false, p)).signals.subGoalWinRate);
  const lines = [
    `default window:    ${regimes(new RuntimePressure())}`,
    `recentWindow 1:    ${regimes(new RuntimePressure({ recentWindow: 1 }))}`, // (2)
    `win rate at 0.3:   ${new RuntimePressure().observeTurn(turn(0, false, false, 0.3)).signals.subGoalWinRate} by default, ${slow.at(-1)} with lowProgressThreshold 0.5`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
