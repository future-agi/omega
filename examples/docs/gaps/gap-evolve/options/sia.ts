// Options of the SIA manifest, task inspection, run import and gate: what each field changes in the
// planned command, the inspection's findings, the metric the import tracks and the gate's reasons.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSiaReferenceGateResult,
  createSiaReferenceRunManifest,
  importSiaReferenceRunEvidence,
  inspectSiaTaskDirectory,
  type SiaReferenceGateOptions,
  type SiaReferenceRunManifestOptions
} from "@omega/bench";

const TASK_DIR = fileURLToPath(new URL("../fixtures/sia/triage-qa/", import.meta.url));
const RUN_DIR = fileURLToPath(new URL("../fixtures/sia/run_7/", import.meta.url));
const NOT_A_TASK = fileURLToPath(new URL("../fixtures/invoice-task/", import.meta.url));

export async function main() {
  const lines: string[] = [];
  const bundled = createSiaReferenceRunManifest({ task: "gpqa" }); // (1)
  lines.push(`defaults:    ${bundled.command.join(" ")}`);
  const custom = createSiaReferenceRunManifest({ // (2)
    task: "lawbench", maxGenerations: 3, runId: "nightly", backend: "openhands",
    metaModel: "claude-sonnet-4-6", taskModel: "gpt-4o-mini", siaExecutable: "/opt/sia/bin/sia",
    extraArgs: ["--seed", "3"], env: ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"],
    workingDirectory: "/tmp/sia-work",
    sourceRepository: { url: "https://github.com/your-org/sia", commit: "abc1234" }
  });
  lines.push(`all options: ${custom.command.join(" ")}`);
  lines.push(`  cwd ${basename(custom.workingDirectory!)}, env ${custom.env.join(", ")}, ` +
    `source ${custom.integrity.sourceReference}`);
  const refused: SiaReferenceRunManifestOptions[] = [
    { task: "gpqa", taskDir: TASK_DIR }, { task: "gpqa", maxGenerations: 0 }
  ];
  for (const bad of refused) {
    try {
      createSiaReferenceRunManifest(bad);
    } catch (error) {
      lines.push(`refused: ${(error as Error).message}`);
    }
  }

  for (const options of [ // (3)
    { taskDir: TASK_DIR },
    { taskDir: TASK_DIR, taskId: "triage-v2", sharedDir: TASK_DIR },
    { taskDir: NOT_A_TASK }
  ]) {
    const inspection = await inspectSiaTaskDirectory(options);
    const findings = inspection.findings.map((finding) => finding.split(/[:;]/)[0]);
    lines.push(`inspect ${inspection.taskId}: ready ${inspection.ready}, ` +
      `findings ${findings.length === 0 ? "none" : findings.join("; ")}`);
  }

  for (const options of [{}, { primaryMetric: "errors" }, // (4)
    { primaryMetric: "errors", metricDirection: "higher-is-better" as const }]) {
    const { summary } = await importSiaReferenceRunEvidence({ runDir: RUN_DIR, ...options });
    const best = `best ${summary.bestMetricValue} at gen ${summary.bestGeneration}`;
    lines.push(`import ${JSON.stringify(options)}: ` +
      `${summary.primaryMetric} ${summary.metricDirection}, ${best}`);
  }

  const accuracy = await importSiaReferenceRunEvidence({ runDir: RUN_DIR });
  const errors = await importSiaReferenceRunEvidence({
    runDir: RUN_DIR, primaryMetric: "errors"
  });
  const cases: Array<[string, SiaReferenceGateOptions, typeof accuracy]> = [ // (5)
    ["defaults", {}, accuracy],
    ["minEvaluatedGenerations 4", { minEvaluatedGenerations: 4 }, accuracy],
    ["maxPrimaryMetric 0.7", { maxPrimaryMetric: 0.7 }, accuracy],
    ["primaryMetric errors", { primaryMetric: "errors" }, accuracy],
    ["requireImprovement", { requireImprovement: true }, errors],
    ["metricDirection higher",
      { requireImprovement: true, metricDirection: "higher-is-better" }, errors]
  ];
  for (const [label, options, evidence] of cases) {
    const gate = createSiaReferenceGateResult(evidence, options);
    const verdict = gate.passed ? "pass" : `fail: ${gate.reasons.join("; ")}`;
    lines.push(`${label.padEnd(26)} ${verdict}`);
  }
  const labelled = createSiaReferenceGateResult(accuracy, { name: "Triage SIA gate" });
  lines.push(`eval result: ${labelled.evalResult.id}, "${labelled.evalResult.name}", ` +
    `score ${labelled.evalResult.score}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
