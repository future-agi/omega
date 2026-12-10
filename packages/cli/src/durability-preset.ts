export type OmegaCliDurabilityPreset = "file" | "sqlite";

export interface OmegaCliStorePathDefaults {
  readonly runStorePath: string;
  readonly workflowRunStorePath: string;
  readonly proofReceiptStorePath: string;
  readonly delegatedWorkArtifactStorePath: string;
  readonly contextRepairPolicyRecordStorePath: string;
  readonly releaseStorePath: string;
  readonly evalStorePath: string;
  readonly onlineEvalWorkerRunStorePath: string;
  readonly appProofDriftWorkerRunStorePath: string;
  readonly benchmarkRepairStorePath: string;
  readonly benchmarkScheduledRunStorePath: string;
  readonly benchmarkCheckpointStorePath: string;
  readonly benchmarkSnapshotStorePath: string;
}

export interface OmegaCliBenchmarkStorePaths {
  readonly repairStorePath: string;
  readonly checkpointStorePath: string;
  readonly snapshotStorePath: string;
  readonly scheduledRunStorePath: string;
}

const fileStorePathDefaults: OmegaCliStorePathDefaults = {
  runStorePath: ".omega/runs.json",
  workflowRunStorePath: ".omega/workflow-runs.json",
  proofReceiptStorePath: ".omega/proof-receipts.json",
  delegatedWorkArtifactStorePath: ".omega/delegated-work.json",
  contextRepairPolicyRecordStorePath: ".omega/context-repair-policy-records.json",
  releaseStorePath: ".omega/releases.json",
  evalStorePath: ".omega/evals.json",
  onlineEvalWorkerRunStorePath: ".omega/release-online-eval-worker-runs.json",
  appProofDriftWorkerRunStorePath: ".omega/app-proof-drift-worker-runs.json",
  benchmarkRepairStorePath: ".omega/bench-repairs.json",
  benchmarkScheduledRunStorePath: ".omega/bench-scheduled-runs.json",
  benchmarkCheckpointStorePath: ".omega/bench-repair-checkpoints.json",
  benchmarkSnapshotStorePath: ".omega/bench-workspace-snapshots.json"
};

const sqliteStorePathDefaults: OmegaCliStorePathDefaults = {
  ...fileStorePathDefaults,
  runStorePath: ".omega/runs.sqlite",
  workflowRunStorePath: ".omega/workflow-runs.sqlite",
  proofReceiptStorePath: ".omega/proof-receipts.sqlite",
  delegatedWorkArtifactStorePath: ".omega/delegated-work.sqlite",
  contextRepairPolicyRecordStorePath: ".omega/context-repair-policy-records.sqlite",
  releaseStorePath: ".omega/releases.sqlite",
  evalStorePath: ".omega/evals.sqlite",
  onlineEvalWorkerRunStorePath: ".omega/release-online-eval-worker-runs.sqlite",
  appProofDriftWorkerRunStorePath: ".omega/app-proof-drift-worker-runs.sqlite",
  benchmarkRepairStorePath: ".omega/bench-repairs.sqlite",
  benchmarkScheduledRunStorePath: ".omega/bench-scheduled-runs.sqlite"
};

export function durabilityPresetFromArgs(args: readonly string[]): OmegaCliDurabilityPreset {
  const rawPreset = valueAfterAny(args, ["--durability-preset", "--store-preset"]);
  if (rawPreset === undefined) {
    return "file";
  }
  const normalized = rawPreset.toLowerCase();
  if (normalized === "file" || normalized === "json") {
    return "file";
  }
  if (normalized === "sqlite") {
    return "sqlite";
  }
  throw new Error(`Unsupported durability preset: ${rawPreset}. Expected file/json or sqlite.`);
}

export function omegaCliStorePathDefaults(preset: OmegaCliDurabilityPreset): OmegaCliStorePathDefaults {
  return preset === "sqlite" ? sqliteStorePathDefaults : fileStorePathDefaults;
}

export function storePathFromArgs(args: readonly string[], flagNames: readonly string[], defaultPath: string): string {
  return valueAfterAny(args, flagNames) ?? defaultPath;
}

export function omegaCliBenchmarkStorePathsFromArgs(
  args: readonly string[],
  defaults: OmegaCliStorePathDefaults
): OmegaCliBenchmarkStorePaths {
  return {
    repairStorePath: storePathFromArgs(args, ["--benchmark-repair-store", "--bench-repair-store"], defaults.benchmarkRepairStorePath),
    checkpointStorePath: storePathFromArgs(args, ["--benchmark-checkpoint-store", "--bench-checkpoint-store"], defaults.benchmarkCheckpointStorePath),
    snapshotStorePath: storePathFromArgs(args, ["--benchmark-snapshot-store", "--bench-snapshot-store"], defaults.benchmarkSnapshotStorePath),
    scheduledRunStorePath: storePathFromArgs(
      args,
      ["--benchmark-schedule-run-store", "--benchmark-scheduled-run-store", "--bench-schedule-run-store", "--bench-scheduled-run-store"],
      defaults.benchmarkScheduledRunStorePath
    )
  };
}

function valueAfterAny(args: readonly string[], flagNames: readonly string[]): string | undefined {
  for (const flagName of flagNames) {
    const index = args.indexOf(flagName);
    if (index >= 0) {
      return args[index + 1];
    }
  }
  return undefined;
}
