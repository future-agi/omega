// Production "Public benchmark suites", SIA evidence: plan an `sia` self-improvement run as a
// command (nothing runs), check that the task keeps its public and private data apart, import the
// generations the runner wrote, and gate them. The import keeps metrics and file hashes only.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSiaReferenceGateResult,
  createSiaReferenceRunManifest,
  importSiaReferenceRunEvidence,
  inspectSiaTaskDirectory
} from "@omega/bench";

const TASK_DIR = fileURLToPath(new URL("./fixtures/sia/triage-qa/", import.meta.url));
const RUN_DIR = fileURLToPath(new URL("./fixtures/sia/run_7/", import.meta.url));

export async function main() {
  const manifest = createSiaReferenceRunManifest({ // (1)
    taskDir: TASK_DIR, maxGenerations: 4, runId: 7, taskModel: "claude-sonnet-4-6"
  });
  const command = manifest.command.map((arg) => (arg === manifest.taskDir ? basename(arg) : arg));
  console.log(`plan: ${command.join(" ")}`);

  const inspection = await inspectSiaTaskDirectory({ taskDir: TASK_DIR }); // (2)
  console.log(`task ${inspection.taskId}: ready ${inspection.ready}, ` +
    `public files ${inspection.publicFiles.join(", ")}, ` +
    `private data ${inspection.privateDataPresent ? "present" : "missing"}`);

  const evidence = await importSiaReferenceRunEvidence({ // (3)
    runDir: RUN_DIR, taskInspection: inspection, manifest
  });
  const { summary } = evidence;
  const statuses = evidence.generations.map((g) => `gen ${g.generation} ${g.status}`);
  console.log(`imported run ${evidence.runId}: ${statuses.join(", ")}`);
  console.log(`  ${summary.primaryMetric} (${summary.metricDirection}): ` +
    `first ${summary.firstMetricValue}, latest ${summary.latestMetricValue}, ` +
    `best ${summary.bestMetricValue} at gen ${summary.bestGeneration}`);

  for (const [label, options] of [ // (4)
    ["release gate",
      { minEvaluatedGenerations: 3, minPrimaryMetric: 0.75, requireImprovement: true }],
    ["strict gate", { minGenerations: 5, minPrimaryMetric: 0.9 }]
  ] as const) {
    const gate = createSiaReferenceGateResult(evidence, options);
    const reasons = gate.reasons.map((reason) => `; ${reason}`).join("");
    console.log(`${label}: ${gate.passed ? "pass" : "fail"}${reasons}`);
  }
  return evidence;
}

if (process.argv[1] === import.meta.filename) await main();
