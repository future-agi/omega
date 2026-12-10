// Options of runHierarchicalGoalRsi and createStallTriggeredDecomposer: when a stall counts, how
// long to wait before adding a sub-goal, and how many sub-goals may be added. The primary gains 0.1
// per epoch up to 0.3, then stops; its target (0.9) is out of reach, so every run uses all epochs.
import {
  createInMemoryElitePool,
  createStallTriggeredDecomposer,
  runHierarchicalGoalRsi,
  type HierarchicalGoalRsiOptions,
  type IslandSpec,
  type MultiGoalSpec
} from "@omega/core";

function counter(id: string, ceiling: number): IslandSpec {
  const evaluator = { evaluate: async (s: string) => ({ passes: true, fitness: Number(s) / 10 }) };
  return {
    id, evaluator,
    makeInput: (migrated) => {
      let source = migrated ?? "0";
      return {
        artifact: { readSource: () => source, writeSource: (next: string) => { source = next; } },
        goal: id,
        codegen: {
          improve: async (cur: string) => ({ source: String(Math.min(ceiling, Number(cur) + 1)) })
        },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: {}, generation: 0 }
      };
    }
  };
}
const spec = (id: string, ceiling: number, target: number): MultiGoalSpec => ({
  id, description: id, target, islands: [counter(id, ceiling)], elitePool: createInMemoryElitePool()
});

export async function main() {
  const cases: Record<string, [Partial<HierarchicalGoalRsiOptions>, number]> = {
    "defaults, trigger 1": [{}, 1],
    "triggerAfterStalledEpochs 3": [{}, 3], // (1)
    "stallEpsilon 0.15": [{ stallEpsilon: 0.15 }, 1], // (2)
    "maxSubGoals 1": [{ maxSubGoals: 1 }, 1], // (3)
    "maxSubGoals 0": [{ maxSubGoals: 0 }, 1]
  };
  const lines: string[] = [];
  for (const [label, [options, trigger]] of Object.entries(cases)) {
    let seed = 7;
    const result = await runHierarchicalGoalRsi(spec("primary", 3, 0.9), {
      sampler: { uniform: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 },
      epochs: 8,
      islandBudget: 1,
      decomposer: createStallTriggeredDecomposer({
        catalog: [spec("sub-a", 9, 0.5), spec("sub-b", 9, 0.5)],
        triggerAfterStalledEpochs: trigger
      }),
      ...options
    });
    const { subGoals: made, subGoalsCreated } = result;
    const added = subGoalsCreated.map((id) => `${id}@${made[id]?.createdAtEpoch}`);
    const subGoals = added.join(" ") || "none";
    lines.push(`${label.padEnd(28)} ${result.stoppedReason}, sub-goals ${subGoals}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
