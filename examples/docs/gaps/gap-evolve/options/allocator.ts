// Options of runMultiGoalRsi and each goal, seen through marginalProgressAllocator: how many island
// runs each goal gets in the next epoch from its progress so far. Goal A just gained 0.3; goal B
// ran and gained nothing. Each goal has two islands.
import {
  createInMemoryElitePool,
  initGoalProgress,
  marginalProgressAllocator,
  type GoalProgress,
  type IslandSpec,
  type MultiGoalSpec
} from "@omega/core";

const stub = (id: string): IslandSpec => ({
  id,
  evaluator: { evaluate: async () => ({ passes: true, fitness: 0 }) },
  makeInput: () => { throw new Error("not run: this example only allocates"); }
});
const goal = (id: string, extra: Partial<MultiGoalSpec> = {}): MultiGoalSpec => ({
  id, description: id, islands: [stub(`${id}-1`), stub(`${id}-2`)],
  elitePool: createInMemoryElitePool(), ...extra
});
const ran = (id: string, lastGain: number, reachedTarget = false): GoalProgress => ({
  ...initGoalProgress(id), started: true, lastGain, reachedTarget
});

export async function main() {
  const progress = new Map([["A", ran("A", 0.3)], ["B", ran("B", 0)]]);
  const done = new Map([["A", ran("A", 0.3, true)], ["B", ran("B", 0)]]);
  const cases: Array<[string, MultiGoalSpec[], number, Map<string, GoalProgress>, number?]> = [
    ["neither goal started, 4 slots", [goal("A"), goal("B")], 4, new Map()],
    ["3 slots", [goal("A"), goal("B")], 3, progress], // (1)
    ["2 slots", [goal("A"), goal("B")], 2, progress],
    ["2 slots, B minSlots 0", [goal("A"), goal("B", { minSlots: 0 })], 2, progress], // (2)
    ["3 slots, B priority 3", [goal("A"), goal("B", { priority: 3 })], 3, progress], // (3)
    ["4 slots", [goal("A"), goal("B")], 4, progress],
    ["4 slots, explorationFloor 1", [goal("A"), goal("B")], 4, progress, 1], // (4)
    ["A reached its target", [goal("A"), goal("B")], 4, done]
  ];
  const lines = cases.map(([label, goals, slots, seen, floor]) => {
    const alloc = marginalProgressAllocator(goals, seen, slots, floor); // (5)
    return `${label.padEnd(30)} A ${alloc.get("A")}, B ${alloc.get("B")}`;
  });
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
