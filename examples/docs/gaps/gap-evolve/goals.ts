// Production "Evolution and self-improvement", goals: two goals share one budget of island runs.
// Effort moves to the goal that still gains; a goal that reaches its target gives its islands up;
// a capability one goal's coder publishes on the shared plane is adopted by the other goal.
import {
  createInMemoryCapabilityPlane,
  createInMemoryElitePool,
  runMultiGoalRsi,
  type IslandSpec
} from "@omega/core";

type Knobs = Record<string, number | boolean>;
type Step = (k: Knobs) => Knobs | Promise<Knobs>;

function island(id: string, fitness: (k: Knobs) => number, step: Step, start: Knobs): IslandSpec {
  const evaluator = {
    evaluate: async (src: string) => ({ passes: true, fitness: fitness(JSON.parse(src)) })
  };
  return {
    id,
    evaluator,
    makeInput: (migrated) => {
      let source = migrated ?? JSON.stringify(start);
      return {
        artifact: { readSource: () => source, writeSource: (next: string) => { source = next; } },
        goal: id,
        codegen: {
          improve: async (cur: string) => ({ source: JSON.stringify(await step(JSON.parse(cur))) })
        },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: {}, generation: 0 }
      };
    }
  };
}

export async function main() {
  const plane = createInMemoryCapabilityPlane(); // (1)
  const searchStep: Step = async (k) => {
    if (Number(k.shards) < 4) return { ...k, shards: Number(k.shards) + 1 };
    await plane.publish({
      id: "result-cache", goalId: "search", name: "cache", payload: "cache", fitness: 1
    });
    return { ...k, cache: true }; // (2)
  };
  const rankStep: Step = async (k) => {
    const shared = await plane.recall(8);
    const adopt = !k.cache && shared.some((c) => c.id === "result-cache");
    if (adopt) return { ...k, cache: true }; // (3)
    return { ...k, features: Number(k.features) + 1 };
  };
  const searchFit = (k: Knobs) => Math.min(1, Number(k.shards) / 4) * 0.8 + (k.cache ? 0.2 : 0);
  const rankFit = (k: Knobs) => Math.min(1, Number(k.features) / 8) * 0.6 + (k.cache ? 0.4 : 0);
  const start = { features: 1, cache: false };
  const rankIslands = ["rank-1", "rank-2"].map((id) => island(id, rankFit, rankStep, start));

  let seed = 7;
  const result = await runMultiGoalRsi([
    {
      id: "search", description: "fast search", target: 1, elitePool: createInMemoryElitePool(),
      islands: [island("search-1", searchFit, searchStep, { shards: 1, cache: false })]
    },
    {
      id: "ranking", description: "good ranking", target: 0.95, islands: rankIslands,
      elitePool: createInMemoryElitePool()
    }
  ], {
    sampler: { uniform: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 },
    epochs: 8,
    islandBudget: 2,
    totalIslandSlots: 2, // (4)
    shared: { capabilityPlane: plane }
  });

  result.allocationByEpoch.forEach((slots, epoch) => {
    const best = (id: string) => result.goals[id]!.fitnessByEpoch[epoch]!.toFixed(2);
    console.log(`epoch ${epoch}  islands search ${slots.search}, ranking ${slots.ranking}` +
      `  best search ${best("search")}, ranking ${best("ranking")}`);
  });
  console.log(`stopped: ${result.stoppedReason} after ${result.epochsRun} epochs`);
  const shared = result.sharedCapabilities.map((c) => `${c.id} from ${c.goalId}`);
  console.log(`shared: ${shared.join(", ")}`);
  console.log(`ranking best: ${result.goals.ranking!.globalBest?.source}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
