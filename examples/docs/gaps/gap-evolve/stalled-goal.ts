// Production "Evolution and self-improvement", complex example: a goal that stalls gets a sub-goal.
// The checkout goal cuts latency until the parser becomes the bottleneck and its score stops
// moving. A stall-triggered decomposer adds a "fast parser" sub-goal; the whole island budget moves
// to it; its verified result is published on the shared plane; the checkout coder recombines its
// own lineage with that result, keeps the child only because it beats both parents, and finishes.
// A lineage DAG records every adopted version, with one two-parent node.
import {
  createInMemoryCapabilityPlane,
  createInMemoryElitePool,
  createLineageDag,
  createStallTriggeredDecomposer,
  recombineLineages,
  runHierarchicalGoalRsi,
  type IslandSpec,
  type MultiGoalCapabilityPlane,
  type RecombineResult
} from "@omega/core";

type Config = { latencyMs: number; parseMs: number };
const START: Config = { latencyMs: 900, parseMs: 400 };
const checkoutFit = (c: Config) => Math.max(0, 1 - (c.latencyMs + c.parseMs) / 1300);
const parserFit = (c: Config) => 1 - c.parseMs / 400;

function island(
  id: string,
  fitness: (c: Config) => number,
  improve: (c: Config) => Promise<Config>,
  onScored?: (c: Config, score: number) => Promise<void>
): IslandSpec {
  const evaluator = {
    evaluate: async (src: string) => {
      const score = fitness(JSON.parse(src));
      await onScored?.(JSON.parse(src), score);
      return { passes: true, fitness: score };
    }
  };
  return {
    id,
    evaluator,
    makeInput: (migrated) => {
      let source = migrated ?? JSON.stringify(START);
      return {
        artifact: { readSource: () => source, writeSource: (next: string) => { source = next; } },
        goal: id,
        codegen: {
          improve: async (cur: string) => ({
            source: JSON.stringify(await improve(JSON.parse(cur)))
          })
        },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: {}, generation: 0 }
      };
    }
  };
}

export async function main() {
  const plane: MultiGoalCapabilityPlane = createInMemoryCapabilityPlane();
  let merged: RecombineResult<Config> | undefined;

  const checkoutCoder = async (cur: Config): Promise<Config> => {
    const [parser] = await plane.recall(1);
    if (parser !== undefined && merged === undefined) { // (1)
      const theirs: Config = JSON.parse(parser.payload);
      merged = await recombineLineages(
        { id: "checkout", genome: cur, fitness: checkoutFit(cur) },
        { id: parser.id, genome: theirs, fitness: checkoutFit(theirs) },
        { merge: (a, b) => ({ latencyMs: a.latencyMs, parseMs: b.parseMs }), evaluate: checkoutFit }
      );
      if (merged.kept) return merged.child!.genome;
    }
    return { ...cur, latencyMs: Math.max(cur.parseMs + 100, cur.latencyMs - 100) }; // (2)
  };
  const parserCoder = async (c: Config): Promise<Config> => ({ ...c, parseMs: c.parseMs / 2 });
  const publishWhenVerified = async (c: Config, score: number) => { // (3)
    if (score < 0.85) return;
    const payload = JSON.stringify(c);
    await plane.publish({
      id: "fast-parser", goalId: "fast-parser", name: "parser", payload, fitness: score
    });
  };

  const checkoutPool = createInMemoryElitePool();
  const parserPool = createInMemoryElitePool();
  const fastParser = {
    id: "fast-parser", description: "parse in 50 ms", target: 0.85, elitePool: parserPool,
    islands: [island("parser", parserFit, parserCoder, publishWhenVerified)]
  };

  let seed = 7;
  const result = await runHierarchicalGoalRsi(
    {
      id: "checkout", description: "fast checkout", target: 0.6, minSlots: 0,
      elitePool: checkoutPool,
      islands: [island("checkout", checkoutFit, checkoutCoder)]
    },
    {
      sampler: { uniform: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 },
      epochs: 8,
      islandBudget: 3,
      totalIslandSlots: 1, // (4)
      decomposer: createStallTriggeredDecomposer({
        catalog: [fastParser],
        triggerAfterStalledEpochs: 1
      }),
      shared: { capabilityPlane: plane }
    }
  );

  const parser = result.subGoals["fast-parser"]!;
  result.allocationByEpoch.forEach((slots, epoch) => {
    const sub = parser.fitnessByEpoch[epoch - parser.createdAtEpoch];
    const subText = sub === undefined ? "" : `, fast-parser ${sub.toFixed(3)}`;
    const main = result.primary.fitnessByEpoch[epoch]!.toFixed(3);
    console.log(`epoch ${epoch}  islands ${JSON.stringify(slots)}  checkout ${main}${subText}`);
  });
  console.log(`stopped: ${result.stoppedReason}; sub-goal from epoch ${parser.createdAtEpoch}`);
  console.log(`recombination: ${merged?.reason}`);

  const dag = createLineageDag(); // (5)
  dag.add({ id: "checkout-v0", parents: [], fitness: checkoutFit(START) });
  dag.add({ id: "parser-v0", parents: [], fitness: parserFit(START) });
  const published = parserPool.all().at(-1)!;
  dag.add({ id: "parser-v1", parents: ["parser-v0"], fitness: published.scalarFitness });
  let parent = "checkout-v0";
  const seen = new Set<string>();
  for (const tip of checkoutPool.all()) {
    if (seen.has(tip.source)) continue;
    seen.add(tip.source);
    if (JSON.parse(tip.source).parseMs < START.parseMs && dag.get("merged") === undefined) {
      const fitness = merged!.child!.fitness;
      dag.add({ id: "merged", parents: [parent, "parser-v1"], fitness }); // (6)
      parent = "merged";
    }
    const id = `checkout-v${seen.size}`;
    dag.add({ id, parents: [parent], fitness: tip.scalarFitness, summary: tip.source });
    parent = id;
  }
  for (const node of dag.nodes()) {
    const from = node.parents.length > 0 ? ` of ${node.parents.join(" + ")}` : "";
    console.log(`  ${node.id.padEnd(12)} ${node.kind}${from}`);
  }
  const ancestors = dag.ancestors(parent).length;
  console.log(`verified: ${dag.verify().ok}; ${parent} has ${ancestors} ancestors`);
  return { result, dag, merged };
}

if (process.argv[1] === import.meta.filename) await main();
