// Options of createTauBenchReferenceRunManifest and createTauBenchReferenceGateResult: what the
// planned command runs, and every threshold the gate can hold a results file to.
import { fileURLToPath } from "node:url";
import {
  createTauBenchReferenceGateResult,
  createTauBenchReferenceRunManifest,
  importTauBenchReferenceRunEvidence,
  type TauBenchReferenceGateOptions
} from "@omega/bench";

const RESULTS = fileURLToPath(new URL("../fixtures/tau-retail/", import.meta.url));

export async function main() {
  const manifest = createTauBenchReferenceRunManifest({ // (1)
    domains: ["airline"], agentLlm: "openai/gpt-4o-mini", userLlm: "openai/gpt-4o-mini",
    numTrials: 2, maxConcurrency: 4, seed: 7, taskIds: ["t-1", "t-2"], saveToPrefix: "nightly"
  });
  const command = manifest.commands[0]!.command.join(" ");
  const lines = [`command: ${command}`, `pass^k: ${manifest.passK}`];

  const evidence = await importTauBenchReferenceRunEvidence({ paths: [RESULTS] });
  const cases: Record<string, TauBenchReferenceGateOptions> = { // (2)
    "minSuccessRate 0.8": { minSuccessRate: 0.8 },
    "minAverageReward 0.7": { minAverageReward: 0.7 },
    "minTrials 20": { minTrials: 20 },
    "maxUnresolvedTrials 2": { maxUnresolvedTrials: 2 },
    "requiredDomains airline": { requiredDomains: ["airline"] },
    "consistent config": { requireConsistentModelConfig: true, maxIntegrityViolations: 0 }
  };
  for (const [label, options] of Object.entries(cases)) {
    const gate = createTauBenchReferenceGateResult(evidence, options);
    lines.push(`${label.padEnd(24)} ${gate.passed ? "pass" : `fail: ${gate.reasons.join("; ")}`}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
