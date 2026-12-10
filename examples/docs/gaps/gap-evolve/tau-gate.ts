// Production "Public benchmark suites", tau-bench evidence: plan a repeated-trial run as commands
// (nothing runs), import a results file the tau2 runner wrote, and gate it. The import keeps
// counts, rewards, pass^k and file hashes, never the transcripts or task text.
import { fileURLToPath } from "node:url";
import {
  createTauBenchReferenceGateResult,
  createTauBenchReferenceRunManifest,
  importTauBenchReferenceRunEvidence
} from "@omega/bench";

const RESULTS = fileURLToPath(new URL("./fixtures/tau-retail/", import.meta.url));

export async function main() {
  const manifest = createTauBenchReferenceRunManifest({ // (1)
    domains: ["retail"], agentLlm: "openai/gpt-4o-mini", userLlm: "openai/gpt-4o-mini", numTrials: 4
  });
  const command = manifest.commands[0]!.command.slice(0, 4).join(" ");
  console.log(`plan: ${command} ... (pass^k for k = ${manifest.passK})`);

  const evidence = await importTauBenchReferenceRunEvidence({ paths: [RESULTS] }); // (2)
  const { summary } = evidence;
  const passK = Object.entries(summary.passAtK).map(([k, v]) => `pass^${k} ${v?.toFixed(2)}`);
  console.log(`imported: ${summary.taskCount} tasks x 4 trials, success ${summary.successRate}`);
  console.log(`  ${passK.join(", ")}`);
  console.log(`transcripts imported: ${evidence.integrity.rawMessagesImported}`);

  for (const [label, options] of [ // (3)
    ["release gate", { minPassAtK: { "1": 0.75, "4": 0.3 }, requireDatasetPinned: true }],
    ["leaderboard gate", { minPassAtK: { "4": 0.5 }, requireCoreDomains: true }]
  ] as const) {
    const gate = createTauBenchReferenceGateResult(evidence, options);
    const reasons = gate.reasons.map((reason) => `; ${reason}`).join("");
    console.log(`${label}: ${gate.passed ? "pass" : "fail"}${reasons}`);
  }
  return evidence;
}

if (process.argv[1] === import.meta.filename) await main();
