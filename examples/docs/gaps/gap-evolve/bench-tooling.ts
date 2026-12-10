// Production "Public benchmark suites", benchmark tooling you can run offline: the named run and
// gate presets, the staged official-campaign ladder, and the worker-recovery chaos suite.
import {
  TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES,
  listTerminalBenchPolicyPresets,
  previousTerminalBenchOfficialCampaignStage,
  runOmegaWorkerRecoveryChaosSuite
} from "@omega/bench";

export async function main() {
  console.log(`presets: ${listTerminalBenchPolicyPresets().map((p) => p.id).join(", ")}`); // (1)

  const ladder = TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES.map((stage) => { // (2)
    const before = previousTerminalBenchOfficialCampaignStage(stage);
    return before === undefined ? `${stage}` : `${stage} (needs the ${before}-trial receipt)`;
  });
  console.log(`campaign stages: ${ladder.join(", ")}`);

  const chaos = await runOmegaWorkerRecoveryChaosSuite(); // (3)
  for (const scenario of chaos.scenarios) {
    const { kind, posture, findings } = scenario;
    console.log(`  ${kind.padEnd(37)} ${posture.padEnd(8)} ${findings.join(" ")}`.trimEnd());
  }
  console.log(chaos.summary);
  return chaos;
}

if (process.argv[1] === import.meta.filename) await main();
