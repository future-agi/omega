import { describe, expect, it } from "vitest";
import {
  durabilityPresetFromArgs,
  omegaCliBenchmarkStorePathsFromArgs,
  omegaCliStorePathDefaults,
  storePathFromArgs
} from "./durability-preset.js";

describe("CLI durability preset", () => {
  it("defaults to file-backed store paths", () => {
    const preset = durabilityPresetFromArgs([]);
    const defaults = omegaCliStorePathDefaults(preset);

    expect(preset).toBe("file");
    expect(defaults).toMatchObject({
      runStorePath: ".omega/runs.json",
      workflowRunStorePath: ".omega/workflow-runs.json",
      proofReceiptStorePath: ".omega/proof-receipts.json",
      delegatedWorkArtifactStorePath: ".omega/delegated-work.json",
      contextRepairPolicyRecordStorePath: ".omega/context-repair-policy-records.json",
      releaseStorePath: ".omega/releases.json",
      evalStorePath: ".omega/evals.json",
      benchmarkRepairStorePath: ".omega/bench-repairs.json",
      benchmarkScheduledRunStorePath: ".omega/bench-scheduled-runs.json"
    });
  });

  it("selects SQLite defaults for ledgers with SQLite backends", () => {
    const preset = durabilityPresetFromArgs(["--durability-preset", "sqlite"]);
    const defaults = omegaCliStorePathDefaults(preset);
    const benchmarkStores = omegaCliBenchmarkStorePathsFromArgs([], defaults);

    expect(preset).toBe("sqlite");
    expect(defaults).toMatchObject({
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
    });
    expect(benchmarkStores).toEqual({
      repairStorePath: ".omega/bench-repairs.sqlite",
      scheduledRunStorePath: ".omega/bench-scheduled-runs.sqlite",
      checkpointStorePath: ".omega/bench-repair-checkpoints.json",
      snapshotStorePath: ".omega/bench-workspace-snapshots.json"
    });
  });

  it("keeps explicit store flags ahead of preset defaults", () => {
    const defaults = omegaCliStorePathDefaults("sqlite");
    const args = [
      "--run-store",
      "/tmp/runs.json",
      "--benchmark-repair-store",
      "/tmp/repairs.db",
      "--benchmark-scheduled-run-store",
      "/tmp/schedules.json",
      "--benchmark-checkpoint-store",
      "/tmp/checkpoints.json"
    ];

    expect(storePathFromArgs(args, ["--run-store"], defaults.runStorePath)).toBe("/tmp/runs.json");
    expect(omegaCliBenchmarkStorePathsFromArgs(args, defaults)).toEqual({
      repairStorePath: "/tmp/repairs.db",
      scheduledRunStorePath: "/tmp/schedules.json",
      checkpointStorePath: "/tmp/checkpoints.json",
      snapshotStorePath: ".omega/bench-workspace-snapshots.json"
    });
  });

  it("accepts the store-preset alias and rejects unknown presets", () => {
    expect(durabilityPresetFromArgs(["--store-preset", "json"])).toBe("file");
    expect(() => durabilityPresetFromArgs(["--durability-preset", "memory"])).toThrow(
      "Unsupported durability preset: memory"
    );
  });
});
