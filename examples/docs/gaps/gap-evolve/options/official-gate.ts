// Options of createTerminalBenchOfficialGateResult: every threshold the gate can hold imported
// official evidence to, each shown on its own against the committed nightly-2 run.
import { privateCopy } from "../../../_shared/private-copy.ts";
import {
  createTerminalBenchOfficialGateResult,
  createTerminalBenchOfficialRunManifest,
  importTerminalBenchOfficialRunEvidence,
  type TerminalBenchOfficialGateOptions
} from "@omega/bench";

const RUN = await privateCopy(new URL("../fixtures/tb-official/nightly-2/", import.meta.url));
const NIGHTLY_1 = await privateCopy(new URL("../fixtures/tb-official/nightly-1/", import.meta.url));

export async function main() {
  const plan = { runner: "tb", agent: "terminus", model: "openai/gpt-4o-mini",
    dataset: "terminal-bench-core==0.1.1" } as const;
  const full = createTerminalBenchOfficialRunManifest(plan);
  const subset = createTerminalBenchOfficialRunManifest({ // (1)
    ...plan, taskIds: ["parse-logs"]
  });
  const evidence = await importTerminalBenchOfficialRunEvidence({ runDir: RUN, manifest: full });
  const subsetEvidence = await importTerminalBenchOfficialRunEvidence({
    runDir: RUN, manifest: subset
  });
  const nightly1 = await importTerminalBenchOfficialRunEvidence({ runDir: NIGHTLY_1 });

  const ok = { minAccuracy: 0.7 }; // (2)
  const cases: Array<[string, TerminalBenchOfficialGateOptions, typeof evidence]> = [
    ["defaults", {}, evidence],
    ["minAccuracy 0.7", ok, evidence],
    ["minPassAtK", { ...ok, minPassAtK: { "1": 0.8, "5": 0.5 } }, evidence],
    ["minResolvedTrials 4", { ...ok, minResolvedTrials: 4 }, evidence],
    ["maxUnresolvedTrials 0", { ...ok, maxUnresolvedTrials: 0 }, evidence],
    ["requireLeaderboardCompatible", { ...ok, requireLeaderboardCompatible: true }, subsetEvidence],
    ["requireDatasetPinned", { ...ok, requireDatasetPinned: true }, evidence],
    ["requireBridgeVerification", { ...ok, requireBridgeVerification: true }, evidence],
    ["requireBridgeExecutedCommand", { ...ok, requireBridgeExecutedCommand: true }, evidence],
    ["allowedRunKinds", { ...ok, allowedRunKinds: ["public-subset"] }, evidence],
    ["maxFailureModeCounts", { ...ok, maxFailureModeCounts: { test_failed: 0 } }, evidence],
    ["minAccuracy 0.5, nightly-1", { minAccuracy: 0.5 }, nightly1], // (3)
    ["maxIntegrityViolations 1", { minAccuracy: 0.5, maxIntegrityViolations: 1 }, nightly1]
  ];
  const lines: string[] = [];
  for (const [label, options, run] of cases) {
    const gate = createTerminalBenchOfficialGateResult(run, options);
    const verdict = gate.passed ? "pass" : `fail: ${gate.reasons.join("; ")}`;
    lines.push(`${label.padEnd(29)} ${verdict}`);
  }
  const labelled = createTerminalBenchOfficialGateResult(evidence, { ...ok, name: "Nightly gate" });
  lines.push(`eval result: ${labelled.evalResult.id}, "${labelled.evalResult.name}", ` +
    `${labelled.evalResult.passedCases} passed, ${labelled.evalResult.failedCases} failed`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
