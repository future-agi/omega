export { sha256Hex } from "./own-fields.js";
export * from "./speculative-arena.js";
export * from "./semantic-lease-graph.js";
export * from "./org-genome.js";
export * from "./time-machine.js";
export * from "./merkle-proof.js";
export * from "./cross-repo-saga.js";
export * from "./federation.js";
export * from "./phase2-proof.js";

import { runMerkleProofBenchmark, type MerkleProofBenchmarkReport } from "./merkle-proof.js";
import { runOrgGenomeEvolutionBenchmark, type OrgGenomeBenchmarkReport } from "./org-genome.js";
import {
  runSemanticLeaseBenchmark,
  type SemanticLeaseBenchmarkReport,
} from "./semantic-lease-graph.js";
import {
  runSpeculativeArenaBenchmark,
  type SpeculativeArenaBenchmarkReport,
} from "./speculative-arena.js";
import { runTimeMachineBenchmark, type TimeMachineBenchmarkReport } from "./time-machine.js";

export interface AllInventionsBenchmarkReport {
  readonly speculativeArena: SpeculativeArenaBenchmarkReport;
  readonly semanticLeaseGraph: SemanticLeaseBenchmarkReport;
  readonly orgGenome: OrgGenomeBenchmarkReport;
  readonly timeMachine: TimeMachineBenchmarkReport;
  readonly merkleProof: MerkleProofBenchmarkReport;
}

/**
 * Combined Suite #7 ("Inventions Advantage Benchmark") helper for packages/swarm/bench/run-benchmarks.mjs.
 */
export async function runAllInventionsBenchmarks(options?: {
  readonly timeMachineNodes?: number;
  readonly merkleLeaves?: number;
}): Promise<AllInventionsBenchmarkReport> {
  const speculativeArena = await runSpeculativeArenaBenchmark();
  const semanticLeaseGraph = runSemanticLeaseBenchmark();
  const orgGenome = runOrgGenomeEvolutionBenchmark();
  const timeMachine = runTimeMachineBenchmark(options?.timeMachineNodes ?? 10_000);
  const merkleProof = runMerkleProofBenchmark(options?.merkleLeaves ?? 10_000);

  return {
    speculativeArena,
    semanticLeaseGraph,
    orgGenome,
    timeMachine,
    merkleProof,
  };
}
