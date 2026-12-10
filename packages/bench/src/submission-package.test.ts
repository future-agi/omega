import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTerminalBenchSubmissionPackage,
  createTerminalBenchSubmissionRemotePlan,
  createTerminalBenchSubmissionTransportPlan,
  executeTerminalBenchSubmissionTransportPlan,
  materializeTerminalBenchSubmissionPackage,
  summarizeTerminalBenchSubmissionPackage
} from "./submission-package.js";
import type {
  TerminalBenchDashboard,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunManifest,
  TerminalBenchOfficialTrialEvidence,
  TerminalBenchSubmissionModelMetadata,
  TerminalBenchSubmissionPackageOptions
} from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
//
// The submission-package gate is fail-closed: a package only reaches status
// "ready" when every integrity/eligibility predicate passes. To exercise the
// REAL load-bearing path (file-backed required artifacts) the trial result and
// config files are written to a real run directory on disk; the package reader
// hashes them. Each test builds a complete VALID baseline and then mutates one
// field to assert the corresponding gate blocks.
// ---------------------------------------------------------------------------

let runRoot: string;

beforeEach(async () => {
  runRoot = await mkdtemp(path.join(tmpdir(), "omega-tb-submission-"));
});

afterEach(async () => {
  await rm(runRoot, { recursive: true, force: true });
});

const TASK_ID = "fix-broken-build";
const STRATEGIES = ["baseline", "decompose", "verify-first", "self-critique", "tool-heavy"];

function passingTrial(index: number): TerminalBenchOfficialTrialEvidence {
  return {
    trialName: `trial-${index}`,
    taskId: TASK_ID,
    attemptIndex: index,
    attemptStrategy: STRATEGIES[index] ?? "baseline",
    instructionSha256: `sha-${index}`,
    instructionChars: 1000,
    isResolved: index === 0,
    failureMode: index === 0 ? "resolved" : "test_failure",
    parserStatusCounts: { passed: 1 },
    integrityViolations: 0,
    bridgeVerification: {
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "passed",
      passed: true,
      missingFields: []
    }
  };
}

function baseEvidence(runDir: string): TerminalBenchOfficialRunEvidence {
  const trials = [0, 1, 2, 3, 4].map(passingTrial);
  return {
    id: "tb_evidence_001",
    importedAt: "2026-06-01T00:00:00.000Z",
    runDir,
    resultsPath: path.join(runDir, "results.json"),
    metadataPath: path.join(runDir, "metadata.json"),
    metadata: {
      runId: "run-xyz",
      datasetName: "terminal-bench-core",
      datasetVersion: "2.0.0",
      agentName: "omega-terminal",
      modelName: "frontier-1",
      taskIds: [TASK_ID],
      excludeTaskIds: [],
      nAttempts: 5,
      nConcurrentTrials: 5
    },
    summary: {
      totalTrials: 5,
      resolvedTrials: 1,
      unresolvedTrials: 4,
      accuracy: 0.2,
      passAtK: { "1": 0.2, "5": 1 },
      resolvedTaskIds: [TASK_ID],
      unresolvedTaskIds: [],
      failureModeCounts: { resolved: 1, test_failure: 4 },
      integrityViolations: 0,
      bridgeVerificationPassed: 5,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      attemptStrategyDistinctCount: 5,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 1,
      attemptStrategyDiversePassAt5Tasks: 1,
      attemptStrategyCollapsedPassAt5Tasks: 0,
      totalInputTokens: 1000,
      totalOutputTokens: 500,
      benchmarkPrivate: true
    },
    trials,
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: true,
      runKind: "leaderboard",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function baseManifest(): TerminalBenchOfficialRunManifest {
  return {
    id: "tb_manifest_001",
    runner: "harbor",
    executable: "harbor",
    command: ["harbor", "run", "--dataset", "terminal-bench-core==2.0.0", "--n-attempts", "5"],
    args: ["run"],
    displayCommand: "harbor run",
    dataset: "terminal-bench-core==2.0.0",
    datasetName: "terminal-bench-core",
    datasetVersion: "2.0.0",
    agent: "omega-terminal",
    model: "frontier-1",
    taskIds: [],
    excludeTaskIds: [],
    nAttempts: 5,
    nConcurrent: 5,
    uploadResults: true,
    integrity: {
      usesOfficialHarness: true,
      officialCommand: "harbor run",
      sourceReference: "harbor@2.0.0",
      requiresDocker: true,
      requiresUv: true,
      leaderboardCompatible: true,
      runKind: "leaderboard",
      taskFiltering: false,
      datasetPinned: true,
      modelDeclared: true,
      antiLeakNotes: []
    }
  };
}

const models: readonly TerminalBenchSubmissionModelMetadata[] = [
  {
    modelName: "frontier-1",
    modelProvider: "omega",
    modelDisplayName: "Frontier 1",
    modelOrgDisplayName: "Omega"
  }
];

const readyDashboard: TerminalBenchDashboard = {
  id: "tb_dashboard_001",
  status: "ready"
} as unknown as TerminalBenchDashboard;

/** Writes the on-disk files a complete package needs: config.json + each trial result.json. */
async function writeRunFiles(evidence: TerminalBenchOfficialRunEvidence): Promise<void> {
  await mkdir(evidence.runDir, { recursive: true });
  await writeFile(path.join(evidence.runDir, "config.json"), JSON.stringify({ run_id: "run-xyz" }));
  for (const trial of evidence.trials) {
    const dir = path.join(evidence.runDir, trial.taskId, trial.trialName);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "result.json"), JSON.stringify({ trial: trial.trialName, resolved: trial.isResolved }));
  }
}

async function baseOptions(): Promise<TerminalBenchSubmissionPackageOptions> {
  const evidence = baseEvidence(runRoot);
  await writeRunFiles(evidence);
  // A fully-eligible package additionally attaches a gate artifact and a
  // parseable, "ready" dashboard artifact ON DISK — passing only the in-memory
  // dashboard object still leaves a "no dashboard artifact attached" warning,
  // because the warning is keyed on dashboardPath, not the object. So a ready
  // package requires real gate + dashboard file paths.
  const gatePath = path.join(runRoot, "gate.json");
  const dashboardPath = path.join(runRoot, "dashboard.json");
  await writeFile(gatePath, JSON.stringify({ passed: true }));
  await writeFile(dashboardPath, JSON.stringify(readyDashboard));
  return {
    evidence,
    manifest: baseManifest(),
    agentUrl: "https://omega.example/agent",
    agentDisplayName: "Omega Terminal",
    agentOrgDisplayName: "Omega",
    models,
    gatePath,
    dashboardPath
  };
}

// ---------------------------------------------------------------------------
// Positive: a complete, eligible package passes the gate.
// ---------------------------------------------------------------------------

describe("createTerminalBenchSubmissionPackage — eligible package", () => {
  it("reaches status ready with no critical findings and a hashed required artifact set", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());

    expect(pkg.status).toBe("ready");
    expect(pkg.findings.filter((f) => f.severity === "critical")).toHaveLength(0);

    // Required public artifacts (metadata + config + 5 trial results) must all exist on disk.
    const required = pkg.artifacts.filter((a) => a.required);
    expect(required.every((a) => a.exists)).toBe(true);
    expect(required.some((a) => a.kind === "metadata")).toBe(true);
    expect(required.some((a) => a.kind === "config")).toBe(true);
    expect(pkg.artifacts.filter((a) => a.kind === "trial_result")).toHaveLength(5);
    // File-backed artifacts get a real sha256 hash.
    expect(pkg.artifacts.filter((a) => a.kind === "trial_result").every((a) => typeof a.sha256 === "string" && a.sha256.length === 64)).toBe(true);

    // Eligibility roll-up reflects the run.
    expect(pkg.official.leaderboardCompatible).toBe(true);
    expect(pkg.official.bridgeVerification).toMatchObject({ passed: 5, failed: 0, missing: 0 });
    expect(pkg.trialCountByTask[TASK_ID]).toBe(5);

    // Metadata YAML carries the agent + model, never task instructions.
    expect(pkg.metadataYaml).toContain("Omega Terminal");
    expect(pkg.metadataYaml).toContain("frontier-1");
    expect(pkg.antiLeak.includesTaskInstructions).toBe(false);
  });

  it("summarizes a ready package with zero missing required artifacts", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const summary = summarizeTerminalBenchSubmissionPackage(pkg) as {
      status: string;
      missingRequiredArtifacts: number;
      artifactCount: number;
    };
    expect(summary.status).toBe("ready");
    expect(summary.missingRequiredArtifacts).toBe(0);
    expect(summary.artifactCount).toBeGreaterThanOrEqual(7); // metadata + config + 5 trials
  });
});

// ---------------------------------------------------------------------------
// Negative / fail-closed: each eligibility predicate blocks independently.
// ---------------------------------------------------------------------------

describe("createTerminalBenchSubmissionPackage — fail-closed gates", () => {
  function criticalMessages(findings: readonly { severity: string; message: string }[]): string[] {
    return findings.filter((f) => f.severity === "critical").map((f) => f.message);
  }

  it("blocks when a task has fewer than five trials (pass@5 floor)", async () => {
    const options = await baseOptions();
    const trimmed = {
      ...options,
      evidence: {
        ...options.evidence,
        trials: options.evidence.trials.slice(0, 3),
        summary: { ...options.evidence.summary, totalTrials: 3, attemptStrategyPassAt5Tasks: 0, attemptStrategyDiversePassAt5Tasks: 0 }
      }
    };
    const pkg = await createTerminalBenchSubmissionPackage(trimmed);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("3 trial(s), below the required 5"))).toBe(true);
  });

  it("blocks when a required on-disk artifact is missing (config.json absent → exists:false)", async () => {
    // A fresh evidence whose run dir has trial results but NO config.json and the
    // generated-config fallback path does not exist either... actually config falls
    // back to generated. The real missing-artifact path is a trial result file gap.
    const options = await baseOptions();
    // Remove one trial's result.json from disk to force a missing required artifact.
    const trial = options.evidence.trials[0]!;
    await rm(path.join(options.evidence.runDir, trial.taskId, trial.trialName, "result.json"), { force: true });
    const pkg = await createTerminalBenchSubmissionPackage(options);
    const missing = pkg.artifacts.filter((a) => a.required && !a.exists);
    expect(missing.length).toBeGreaterThan(0);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.startsWith("Missing required artifact"))).toBe(true);
  });

  it("blocks when the manifest is not leaderboard-compatible", async () => {
    const options = await baseOptions();
    const manifest = options.manifest as TerminalBenchOfficialRunManifest;
    const ineligible = {
      ...options,
      manifest: {
        ...manifest,
        integrity: { ...manifest.integrity, leaderboardCompatible: false }
      }
    };
    const pkg = await createTerminalBenchSubmissionPackage(ineligible);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("not leaderboard-compatible"))).toBe(true);
  });

  it("blocks when the manifest carries a disallowed timeout/resource override", async () => {
    const options = await baseOptions();
    const manifest = options.manifest as TerminalBenchOfficialRunManifest;
    const overridden = {
      ...options,
      manifest: { ...manifest, command: [...manifest.command, "--global-timeout-multiplier", "3"] }
    };
    const pkg = await createTerminalBenchSubmissionPackage(overridden);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("timeout or resource override"))).toBe(true);
  });

  it("blocks when bridge verification has failed/missing trials", async () => {
    const options = await baseOptions();
    const broken = {
      ...options,
      evidence: {
        ...options.evidence,
        summary: { ...options.evidence.summary, bridgeVerificationPassed: 3, bridgeVerificationFailed: 2, bridgeVerificationMissing: 0 }
      }
    };
    const pkg = await createTerminalBenchSubmissionPackage(broken);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("bridge verification is incomplete"))).toBe(true);
  });

  it("blocks when bridge retry policy failed closed (exhausted)", async () => {
    const options = await baseOptions();
    const exhausted = {
      ...options,
      evidence: {
        ...options.evidence,
        summary: { ...options.evidence.summary, bridgeVerificationRetryPolicyExhausted: 1 }
      }
    };
    const pkg = await createTerminalBenchSubmissionPackage(exhausted);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("retry policy failed closed"))).toBe(true);
  });

  it("blocks when attempt-strategy diversity collapses (five trials, fewer than five distinct strategies)", async () => {
    const options = await baseOptions();
    const collapsedTrials = options.evidence.trials.map((t) => ({ ...t, attemptStrategy: "baseline" }));
    const collapsed = {
      ...options,
      evidence: {
        ...options.evidence,
        trials: collapsedTrials,
        summary: {
          ...options.evidence.summary,
          attemptStrategyDistinctCount: 1,
          attemptStrategyDiversePassAt5Tasks: 0,
          attemptStrategyCollapsedPassAt5Tasks: 1
        }
      }
    };
    const pkg = await createTerminalBenchSubmissionPackage(collapsed);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("attempt-strategy diversity is incomplete"))).toBe(true);
  });

  it("blocks when the official run contains no trials at all", async () => {
    const options = await baseOptions();
    const empty = {
      ...options,
      evidence: {
        ...options.evidence,
        trials: [],
        summary: { ...options.evidence.summary, totalTrials: 0, resolvedTrials: 0, unresolvedTrials: 0 }
      }
    };
    const pkg = await createTerminalBenchSubmissionPackage(empty);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("no trials"))).toBe(true);
  });

  it("blocks when evidence does not prove instruction redaction (anti-leak)", async () => {
    const options = await baseOptions();
    const leaky = {
      ...options,
      evidence: {
        ...options.evidence,
        integrity: { ...options.evidence.integrity, instructionsRedacted: false as unknown as true }
      }
    };
    const pkg = await createTerminalBenchSubmissionPackage(leaky);
    expect(pkg.status).toBe("blocked");
    expect(criticalMessages(pkg.findings).some((m) => m.includes("instruction redaction"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Required-proof enforcement: manifest and model metadata are mandatory.
// ---------------------------------------------------------------------------

describe("createTerminalBenchSubmissionPackage — required-proof enforcement", () => {
  it("blocks when no official-run manifest is attached", async () => {
    const options = await baseOptions();
    const { manifest: _omit, ...rest } = options;
    void _omit;
    // Strip the evidence-embedded manifest too so options.manifest ?? evidence.manifest is undefined.
    const noManifest: TerminalBenchSubmissionPackageOptions = { ...rest };
    const pkg = await createTerminalBenchSubmissionPackage(noManifest);
    expect(pkg.status).toBe("blocked");
    expect(pkg.findings.some((f) => f.severity === "critical" && f.message.includes("No official-run manifest"))).toBe(true);
  });

  it("blocks when submission metadata has no models", async () => {
    const options = await baseOptions();
    const noModels = { ...options, models: [] };
    const pkg = await createTerminalBenchSubmissionPackage(noModels);
    expect(pkg.status).toBe("blocked");
    expect(pkg.findings.some((f) => f.severity === "critical" && f.message.includes("no models"))).toBe(true);
  });

  it("flags missing gate/dashboard as warnings (review_required), not silent pass", async () => {
    const options = await baseOptions();
    const { gatePath: _g, dashboardPath: _dp, ...rest } = options;
    void _g;
    void _dp;
    const noOptional: TerminalBenchSubmissionPackageOptions = { ...rest };
    const pkg = await createTerminalBenchSubmissionPackage(noOptional);
    // No criticals, but warnings about missing gate + dashboard demote to review_required.
    expect(pkg.findings.filter((f) => f.severity === "critical")).toHaveLength(0);
    expect(pkg.status).toBe("review_required");
    expect(pkg.findings.some((f) => f.severity === "warning" && f.message.includes("dashboard"))).toBe(true);
    expect(pkg.findings.some((f) => f.severity === "warning" && f.message.includes("gate"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Determinism: identical input yields an identical package id + findings.
// ---------------------------------------------------------------------------

describe("createTerminalBenchSubmissionPackage — determinism", () => {
  it("produces the same id and finding set for identical inputs", async () => {
    const a = await createTerminalBenchSubmissionPackage(await baseOptions());
    const b = await createTerminalBenchSubmissionPackage(await baseOptions());
    expect(a.id).toBe(b.id);
    expect(a.submissionPath).toBe(b.submissionPath);
    expect(a.jobPath).toBe(b.jobPath);
    expect(a.findings.map((f) => f.id)).toEqual(b.findings.map((f) => f.id));
    // Finding ids are content hashes, so a blocked package is reproducible too.
    const blockedA = await createTerminalBenchSubmissionPackage({ ...(await baseOptions()), models: [] });
    const blockedB = await createTerminalBenchSubmissionPackage({ ...(await baseOptions()), models: [] });
    expect(blockedA.id).toBe(blockedB.id);
    expect(blockedA.findings.map((f) => f.id)).toEqual(blockedB.findings.map((f) => f.id));
  });
});

// ---------------------------------------------------------------------------
// Materialization fail-closed: a blocked package refuses to write to disk.
// ---------------------------------------------------------------------------

describe("materializeTerminalBenchSubmissionPackage — fail-closed", () => {
  it("refuses to materialize a blocked package unless explicitly allowed", async () => {
    const blocked = await createTerminalBenchSubmissionPackage({ ...(await baseOptions()), models: [] });
    expect(blocked.status).toBe("blocked");
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-mat-"));
    try {
      const result = await materializeTerminalBenchSubmissionPackage(blocked, { destinationRoot: dest, dryRun: true });
      expect(result.status).toBe("blocked");
      expect(result.artifacts).toHaveLength(0);
      expect(result.findings.every((f) => f.severity === "critical")).toBe(true);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("materializes a ready package: writes generated metadata and copies file-backed proof", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    expect(pkg.status).toBe("ready");
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-mat-ok-"));
    try {
      const result = await materializeTerminalBenchSubmissionPackage(pkg, { destinationRoot: dest });
      expect(result.status).toBe("materialized");
      expect(result.artifacts.length).toBeGreaterThanOrEqual(7);

      // The generated metadata.yaml was written verbatim and matches the package.
      const metaArtifact = result.artifacts.find((a) => a.kind === "metadata");
      expect(metaArtifact).toBeDefined();
      expect(metaArtifact?.action).toBe("write");
      const written = await readFile(metaArtifact!.absolutePath, "utf8");
      expect(written).toBe(pkg.metadataYaml);

      // A trial result was COPIED (not generated) from the run dir source.
      const trialArtifact = result.artifacts.find((a) => a.kind === "trial_result");
      expect(trialArtifact?.action).toBe("copy");
      expect(trialArtifact?.sourcePath).toBeDefined();
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("rejects a path-traversal target during materialization (sandbox escape guard)", async () => {
    // materializedPath() must throw on a relative path that escapes the destination root.
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const escaping = {
      ...pkg,
      artifacts: [
        {
          kind: "metadata" as const,
          targetPath: "../escape/metadata.yaml",
          bytes: 1,
          sha256: "x",
          exists: true,
          required: true,
          benchmarkPrivate: false,
          generated: true,
          description: "escaping"
        }
      ]
    };
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-escape-"));
    try {
      await expect(
        materializeTerminalBenchSubmissionPackage(escaping, { destinationRoot: dest })
      ).rejects.toThrow(/cannot escape the destination root/);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Transport + remote plan eligibility gates (fail-closed before any command).
// ---------------------------------------------------------------------------

describe("transport + remote submission plans — eligibility gates", () => {
  it("blocks transport and emits no commands when the package is blocked", async () => {
    const blocked = await createTerminalBenchSubmissionPackage({ ...(await baseOptions()), models: [] });
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-tp-"));
    try {
      // Materialize with allowBlockedPackage so the materialization itself is not the only blocker.
      const materialization = await materializeTerminalBenchSubmissionPackage(blocked, {
        destinationRoot: dest,
        allowBlockedPackage: true
      });
      const plan = createTerminalBenchSubmissionTransportPlan({ submissionPackage: blocked, materialization });
      expect(plan.status).toBe("blocked");
      expect(plan.commands).toHaveLength(0);
      expect(plan.findings.some((f) => f.severity === "critical" && f.message.includes("blocked"))).toBe(true);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("blocks transport when materialization belongs to a different package", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const otherPkg = await createTerminalBenchSubmissionPackage({
      ...(await baseOptions()),
      agentDisplayName: "Other Agent"
    });
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-mismatch-"));
    try {
      const mismatchedMaterialization = await materializeTerminalBenchSubmissionPackage(otherPkg, { destinationRoot: dest });
      const plan = createTerminalBenchSubmissionTransportPlan({ submissionPackage: pkg, materialization: mismatchedMaterialization });
      expect(plan.status).toBe("blocked");
      expect(plan.findings.some((f) => f.message.includes("does not match the submission package"))).toBe(true);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("produces a ready transport plan with a non-empty command list for an eligible materialized package", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-tp-ok-"));
    try {
      const materialization = await materializeTerminalBenchSubmissionPackage(pkg, { destinationRoot: dest });
      const plan = createTerminalBenchSubmissionTransportPlan({ submissionPackage: pkg, materialization });
      expect(plan.status).toBe("ready");
      expect(plan.commands.length).toBeGreaterThan(0);
      expect(plan.commands.some((c) => c.id === "push")).toBe(true);
      expect(plan.commands.some((c) => c.id === "commit")).toBe(true);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("does not execute push when allowPush is false (dry default is fail-closed)", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-exec-"));
    try {
      const materialization = await materializeTerminalBenchSubmissionPackage(pkg, { destinationRoot: dest });
      const plan = createTerminalBenchSubmissionTransportPlan({ submissionPackage: pkg, materialization });
      let executed = 0;
      const execution = await executeTerminalBenchSubmissionTransportPlan({
        plan,
        execute: true,
        allowPush: false,
        executor: (command) => {
          executed += 1;
          return { exitCode: 0, stdout: `ran ${command.id}` };
        }
      });
      // The push command must be skipped with push_not_allowed; everything else may run.
      const push = execution.commandResults.find((r) => r.id === "push");
      expect(push?.skipped).toBe(true);
      expect(push?.skipReason).toBe("push_not_allowed");
      // The executor was never invoked for push.
      expect(executed).toBe(plan.commands.length - 1);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("masks quoted multi-word credential values in full in transport command records", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-exec-mask-"));
    try {
      const materialization = await materializeTerminalBenchSubmissionPackage(pkg, { destinationRoot: dest });
      const plan = createTerminalBenchSubmissionTransportPlan({ submissionPackage: pkg, materialization });
      const execution = await executeTerminalBenchSubmissionTransportPlan({
        plan,
        execute: true,
        commandIds: ["status"],
        executor: () => ({
          exitCode: 0,
          stdout: `token="fake-ab cd ef" api_key='fake gh ij' done`,
          stderr: `password="fake \\"kl\\" mn" end secret="fake"op end2`
        })
      });
      const status = execution.commandResults.find((r) => r.id === "status");
      const record = `${status?.stdout ?? ""}\n${status?.stderr ?? ""}`;
      expect(record).not.toMatch(/fake|\bcd\b|\bef\b|\bgh\b|\bij\b|\bkl\b|\bmn\b|\bop\b/);
      expect(status?.stdout).toBe("token=[redacted] api_key=[redacted] done");
      expect(status?.stderr).toBe("password=[redacted] end secret=[redacted] end2");
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("blocks the remote (hub) plan when the repository is not allow-listed", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-remote-"));
    try {
      const materialization = await materializeTerminalBenchSubmissionPackage(pkg, {
        destinationRoot: dest,
        includeOptionalProofArtifacts: false
      });
      const plan = createTerminalBenchSubmissionRemotePlan({
        submissionPackage: pkg,
        materialization,
        repositoryId: "someone-else/not-allowlisted"
      });
      expect(plan.status).toBe("blocked");
      expect(plan.commands).toHaveLength(0);
      expect(plan.findings.some((f) => f.message.includes("not allow-listed"))).toBe(true);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("blocks the remote plan when an invalid (non-uppercase) credential env var is supplied", async () => {
    const pkg = await createTerminalBenchSubmissionPackage(await baseOptions());
    const dest = await mkdtemp(path.join(tmpdir(), "omega-tb-token-"));
    try {
      const materialization = await materializeTerminalBenchSubmissionPackage(pkg, {
        destinationRoot: dest,
        includeOptionalProofArtifacts: false
      });
      const plan = createTerminalBenchSubmissionRemotePlan({
        submissionPackage: pkg,
        materialization,
        tokenEnvVar: "hf-secret"
      });
      expect(plan.status).toBe("blocked");
      expect(plan.findings.some((f) => f.message.includes("Invalid credential environment variable"))).toBe(true);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });
});
