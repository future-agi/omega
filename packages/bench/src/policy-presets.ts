import type { JsonObject } from "@omega/core";
import { createTerminalBenchOfficialRunManifest } from "./official-adapter.js";
import { createTerminalBenchOfficialGateResult } from "./official-gate.js";
import type {
  TerminalBenchOfficialGateOptions,
  TerminalBenchOfficialGateResult,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunManifest,
  TerminalBenchOfficialRunOptions,
  TerminalBenchPolicyPreset,
  TerminalBenchPolicyPresetId
} from "./types.js";

const policyPresets = [
  {
    id: "local-smoke",
    name: "Local Smoke",
    scope: "local",
    description: "Small local or custom dataset proof for checking the agent loop, sandbox, and result import path.",
    officialRun: {
      nTasks: 1,
      nConcurrent: 1,
      nAttempts: 1
    },
    officialGate: {
      minAccuracy: 1,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 0,
      allowedRunKinds: ["local-dataset", "custom", "public-subset"]
    },
    evidenceRequirements: [
      "official_results_imported",
      "instructions_redacted",
      "single_task_resolved",
      "benchmark_private_retention"
    ],
    antiLeakNotes: [
      "Use local-smoke for harness confidence, not leaderboard claims.",
      "Exact task text remains benchmark-private unless a reviewed task-scoped replay is created."
    ],
    releaseGateRecommended: false
  },
  {
    id: "public-subset",
    name: "Public Subset",
    scope: "public-subset",
    description: "Pinned public subset run for fast regression checks before broader benchmark execution.",
    officialRun: {
      runner: "harbor",
      dataset: "terminal-bench@2.0",
      nTasks: 5,
      nConcurrent: 2,
      nAttempts: 1
    },
    officialGate: {
      minAccuracy: 0.8,
      minResolvedTrials: 4,
      maxUnresolvedTrials: 1,
      requireDatasetPinned: true,
      allowedRunKinds: ["public-subset"]
    },
    evidenceRequirements: [
      "official_results_imported",
      "dataset_pinned",
      "public_subset_integrity",
      "failure_modes_bounded",
      "instructions_redacted"
    ],
    antiLeakNotes: [
      "Subset results are useful release evidence but are not leaderboard-compatible.",
      "Do not promote task-specific memories from subset failures without reviewed task-scoped replay."
    ],
    releaseGateRecommended: true
  },
  {
    id: "release-candidate",
    name: "Release Candidate",
    scope: "release",
    description: "Broader pinned benchmark check intended to guard agent-framework releases before promotion.",
    officialRun: {
      runner: "harbor",
      dataset: "terminal-bench@2.0",
      nTasks: 25,
      nConcurrent: 4,
      nAttempts: 1
    },
    officialGate: {
      minAccuracy: 0.88,
      minResolvedTrials: 22,
      maxUnresolvedTrials: 3,
      requireDatasetPinned: true,
      allowedRunKinds: ["public-subset", "leaderboard"]
    },
    evidenceRequirements: [
      "official_results_imported",
      "dataset_pinned",
      "release_accuracy_threshold",
      "bounded_unresolved_trials",
      "failure_taxonomy_review"
    ],
    antiLeakNotes: [
      "Release-candidate runs may use task filters, so they must not be represented as full leaderboard evidence.",
      "Failed tasks should enter benchmark-private repair reports and reviewed regression packs."
    ],
    releaseGateRecommended: true
  },
  {
    id: "leaderboard-top5",
    name: "Leaderboard Top 5",
    scope: "leaderboard",
    description: "Practical full official run gate for entering the current Terminal-Bench 2.0 top-5 band.",
    officialRun: {
      runner: "harbor",
      dataset: "terminal-bench@2.0",
      nConcurrent: 8,
      nAttempts: 5
    },
    officialGate: {
      minAccuracy: 0,
      minPassAtK: {
        "5": 0.85
      },
      requireLeaderboardCompatible: true,
      requireDatasetPinned: true,
      requireBridgeVerification: true,
      requireBridgeExecutedCommand: true,
      allowedRunKinds: ["leaderboard"],
      metadata: {
        target: "terminal-bench-2.0-top-5",
        targetSnapshotDate: "2026-06-03",
        targetBasis: "public leaderboard top-5 band was approximately low-80s pass@5; gate uses 0.85 as a practical entry threshold"
      }
    },
    evidenceRequirements: [
      "official_results_imported",
      "leaderboard_compatible",
      "dataset_pinned",
      "full_run_integrity",
      "bridge_verification_proof",
      "bridge_executed_command_proof",
      "pass_at_5_strategy_diversity",
      "pass_at_5_top5_threshold",
      "instructions_redacted"
    ],
    antiLeakNotes: [
      "Top-5 evidence must come from the official harness with five diversified attempts and no task filters.",
      "Pass@5 is the target metric; do not substitute trial-level local repair accuracy for public leaderboard claims."
    ],
    releaseGateRecommended: true
  },
  {
    id: "leaderboard-strict",
    name: "Strict Full Run",
    scope: "leaderboard",
    description: "Pinned full official run gate for promotion claims that require full-run integrity.",
    officialRun: {
      runner: "harbor",
      dataset: "terminal-bench@2.0",
      nConcurrent: 8,
      nAttempts: 5
    },
    officialGate: {
      minAccuracy: 0.95,
      requireLeaderboardCompatible: true,
      requireDatasetPinned: true,
      requireBridgeVerification: true,
      requireBridgeExecutedCommand: true,
      allowedRunKinds: ["leaderboard"],
      maxUnresolvedTrials: 4
    },
    evidenceRequirements: [
      "official_results_imported",
      "leaderboard_compatible",
      "dataset_pinned",
      "full_run_integrity",
      "bridge_verification_proof",
      "bridge_executed_command_proof",
      "pass_at_5_strategy_diversity",
      "high_accuracy_threshold",
      "instructions_redacted"
    ],
    antiLeakNotes: [
      "Strict full-run evidence can support promotion claims only when imported from official harness output.",
      "Private task content, transcripts, and recordings remain outside global learning by default."
    ],
    releaseGateRecommended: true
  }
] as const satisfies readonly TerminalBenchPolicyPreset[];

export function listTerminalBenchPolicyPresets(): TerminalBenchPolicyPreset[] {
  return policyPresets.map(cloneJson);
}

export function getTerminalBenchPolicyPreset(id: TerminalBenchPolicyPresetId | string): TerminalBenchPolicyPreset {
  const preset = policyPresets.find((candidate) => candidate.id === id);
  if (preset === undefined) {
    throw new Error(`Unsupported Terminal-Bench policy preset: ${id}`);
  }
  return cloneJson(preset);
}

export function terminalBenchPolicyPresetToJson(preset: TerminalBenchPolicyPreset): JsonObject {
  return cloneJson(preset) as unknown as JsonObject;
}

export function createTerminalBenchOfficialRunManifestForPolicyPreset(
  presetId: TerminalBenchPolicyPresetId | string,
  options: TerminalBenchOfficialRunOptions
): TerminalBenchOfficialRunManifest {
  const preset = getTerminalBenchPolicyPreset(presetId);
  const merged = {
    ...preset.officialRun,
    ...options
  };
  if (options.agentImportPath !== undefined) {
    delete (merged as { agent?: string }).agent;
  }
  if (options.agent !== undefined) {
    delete (merged as { agentImportPath?: string }).agentImportPath;
  }
  if (options.nTasks === undefined && (options.taskIds?.length ?? 0) > 0) {
    delete (merged as { nTasks?: number }).nTasks;
  }
  return createTerminalBenchOfficialRunManifest(merged);
}

export function createTerminalBenchOfficialGateResultForPolicyPreset(
  evidence: TerminalBenchOfficialRunEvidence,
  presetId: TerminalBenchPolicyPresetId | string,
  overrides: TerminalBenchOfficialGateOptions = {}
): TerminalBenchOfficialGateResult {
  const preset = getTerminalBenchPolicyPreset(presetId);
  return createTerminalBenchOfficialGateResult(evidence, {
    ...preset.officialGate,
    ...overrides,
    metadata: {
      preset: preset.id,
      presetScope: preset.scope,
      presetReleaseGateRecommended: preset.releaseGateRecommended,
      ...(preset.officialGate.metadata ?? {}),
      ...(overrides.metadata ?? {})
    }
  });
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
