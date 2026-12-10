import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertTerminalBenchOfficialLaunchIdentityBeforeLaunch } from "./official-adapter.js";
import {
  readOptionalTerminalBenchHostAuthenticatedHandoff
} from "./host-authenticated-official-grader-handoff.js";
import { createTerminalBenchOfficialRunExecutionReceipt } from "./official-run-receipt.js";
import {
  importTerminalBenchOfficialRunEvidence,
  validateTerminalBenchOfficialHarborJob,
  type TerminalBenchOfficialHarborJobIdentity
} from "./official-results.js";
import type {
  TerminalBenchOfficialCampaignExpandedTrial
} from "./official-campaign-plan.js";
import type {
  TerminalBenchOfficialCampaignTrialExecutionResult
} from "./official-campaign-receipt.js";
import {
  classifyTerminalBenchOfficialCampaignRetryableFailure,
  type TerminalBenchOfficialCampaignTrialExecutor
} from "./official-campaign-runner.js";
import type {
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunManifest
} from "./types.js";
import {
  createTerminalBenchReleaseTaskBinding,
  OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV,
  OMEGA_TERMINAL_BENCH_RELEASE_TASK_ID_ENV
} from "./terminal-bench-release-task-binding.js";
import {
  terminalBenchOfficialHarborDockerEnvironment
} from "./official-harbor-runtime-capability.js";

export type TerminalBenchOfficialCampaignHarborJobState =
  | "missing"
  | "pending"
  | "running"
  | "completed";

const OMEGA_TERMINAL_BENCH_HARBOR_JOB_CLAIM_PROTOCOL =
  "omega-terminal-bench-harbor-job-claim/v1" as const;
const OMEGA_TERMINAL_BENCH_HARBOR_ARCHIVE_LINEAGE_PROTOCOL =
  "omega-terminal-bench-harbor-archive-lineage/v1" as const;
const OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_RESULT_PROTOCOL =
  "omega-alpha-parity-official-grader-result/v1" as const;
const OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_AUTHORITY =
  "terminal_bench_official_grader_exact_task_runtime/v1" as const;
const OMEGA_HARBOR_PRIVATE_VERIFIER_ROOT =
  ".omega-harbor-private-verifier" as const;
// The campaign plan binds the runner executable and explicit runnerEnv. Ambient
// values are limited to host operation and credentials; code loaders must be
// declared in runnerEnv to become part of the persisted launch identity.
const OMEGA_TERMINAL_BENCH_HARBOR_INHERITED_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
  "DOCKER_API_VERSION",
  "DOCKER_DEFAULT_PLATFORM",
  "DOCKER_BUILDKIT",
  "DOCKER_AUTH_CONFIG",
  "BUILDKIT_HOST",
  "BUILDKIT_PROGRESS",
  "XDG_RUNTIME_DIR",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "OPENAI_API_KEY",
  "OMEGA_TB_AUTH_MODE",
  "OMEGA_TB_OAUTH_TOKEN",
  "OMEGA_TB_OAUTH_ACCOUNT_ID",
  "OMEGA_TB_OAUTH_REFRESH"
] as const;

type TerminalBenchOfficialCampaignHarborOperation =
  | "new"
  | "resumed"
  | "recovered"
  | "provider_transport_recovery"
  | "agent_parity_recovery";

type TerminalBenchOfficialCampaignHarborRecoveryOperation = Extract<
  TerminalBenchOfficialCampaignHarborOperation,
  "provider_transport_recovery" | "agent_parity_recovery"
>;

interface TerminalBenchOfficialCampaignHarborJobClaim {
  readonly path: string;
  readonly token: string;
}

interface TerminalBenchOfficialCampaignHarborJobClaimOwner {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_HARBOR_JOB_CLAIM_PROTOCOL;
  readonly trialId: string;
  readonly expectedRunDir: string;
  readonly pid: number;
  readonly hostname: string;
  readonly token: string;
  readonly acquiredAt: string;
}

interface TerminalBenchOfficialCampaignHarborArchiveLineage {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_HARBOR_ARCHIVE_LINEAGE_PROTOCOL;
  readonly trialId: string;
  readonly planId: string;
  readonly expectedRunDir: string;
  readonly operation: TerminalBenchOfficialCampaignHarborRecoveryOperation;
  readonly archivedRunDir: string;
  readonly phase: "archive_planned" | "archived" | "recovery_launch_dispatched";
  readonly sourceEvidenceId: string;
  readonly previousEvidenceId: string | null;
  readonly createdAt: string;
}

export interface TerminalBenchOfficialCampaignHarborExecutorOptions {
  /** Environment values are allowlisted before Harbor starts and never written to receipts. */
  readonly environment?: NodeJS.ProcessEnv;
  /** Optional dotenv-style file merged before explicit runnerEnv assignments. */
  readonly envFile?: string;
  readonly inheritOutput?: boolean;
  /** Poll interval only; there is intentionally no elapsed-time execution cap. */
  readonly pollIntervalMs?: number;
  readonly now?: () => string;
  /** Explicit operator assertion that an existing unfinished Harbor job no longer has a live owner. */
  readonly resumeDeadOwner?: boolean;
  /**
   * Required to resume an unfinished Harbor job. A dead campaign claim owner
   * does not prove that its Harbor child process has stopped.
   */
  readonly proveHarborJobOwnerDead?: (input: {
    readonly trial: TerminalBenchOfficialCampaignExpandedTrial;
    readonly jobPath: string;
  }) => Promise<boolean>;
  /** Trusted fingerprint of the installed alpha-parity runtime, required before any fresh launch. */
  readonly runtimeAgentParityFingerprint?: string;
  /** Test-only observer called after each successful lineage durability barrier. */
  readonly onLineageDurabilitySync?: (input: {
    readonly kind: "file" | "directory";
    readonly path: string;
  }) => void;
  readonly runCommand?: (input: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly environment: NodeJS.ProcessEnv;
    readonly inheritOutput: boolean;
  }) => Promise<number>;
  readonly jobState?: (jobPath: string) => Promise<TerminalBenchOfficialCampaignHarborJobState>;
  readonly validateJob?: (input: {
    readonly manifest: TerminalBenchOfficialRunManifest;
    readonly jobPath: string;
  }) => Promise<TerminalBenchOfficialHarborJobIdentity>;
  readonly importEvidence?: (input: {
    readonly runDir: string;
    readonly manifest: TerminalBenchOfficialRunManifest;
  }) => Promise<TerminalBenchOfficialRunEvidence>;
  readonly writeEvidence?: (outputPath: string, evidence: TerminalBenchOfficialRunEvidence) => Promise<void>;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/**
 * Real Harbor executor used only when the CLI has received an explicit --execute.
 * It imports a completed job before it ever considers launching a fresh run.
 * Resuming an unfinished directory requires an explicit dead-owner assertion so
 * an active Harbor process cannot be raced after a campaign process restart.
 */
export function createTerminalBenchOfficialCampaignHarborExecutor(
  options: TerminalBenchOfficialCampaignHarborExecutorOptions = {}
): TerminalBenchOfficialCampaignTrialExecutor {
  let environmentFromFile: Promise<Record<string, string>> | undefined;
  return async (trial) => {
    if (trial.manifest.runner !== "harbor") {
      throw new Error(`Official campaign Harbor executor received a non-Harbor trial: ${trial.id}`);
    }
    environmentFromFile ??= options.envFile === undefined
      ? Promise.resolve({})
      : readEnvironmentFile(options.envFile);
    return executeTerminalBenchOfficialCampaignHarborTrial(trial, {
      ...options,
      environment: {
        ...(options.environment ?? process.env),
        ...(await environmentFromFile)
      }
    });
  };
}

export async function executeTerminalBenchOfficialCampaignHarborTrial(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  options: TerminalBenchOfficialCampaignHarborExecutorOptions = {}
): Promise<TerminalBenchOfficialCampaignTrialExecutionResult> {
  if (trial.manifest.runner !== "harbor") {
    throw new Error(`Official campaign Harbor executor received a non-Harbor trial: ${trial.id}`);
  }
  const now = options.now ?? (() => new Date().toISOString());
  const claim = await acquireTerminalBenchOfficialCampaignHarborJobClaim(
    trial,
    options.resumeDeadOwner === true,
    now()
  );
  try {
    return await executeClaimedTerminalBenchOfficialCampaignHarborTrial(trial, options, now);
  } finally {
    await releaseTerminalBenchOfficialCampaignHarborJobClaim(claim);
  }
}

async function executeClaimedTerminalBenchOfficialCampaignHarborTrial(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  options: TerminalBenchOfficialCampaignHarborExecutorOptions,
  now: () => string
): Promise<TerminalBenchOfficialCampaignTrialExecutionResult> {
  const jobState = options.jobState ?? readTerminalBenchOfficialCampaignHarborJobState;
  const validateJob = options.validateJob ?? validateTerminalBenchOfficialHarborJob;
  const importEvidenceSource = options.importEvidence ?? importTerminalBenchOfficialRunEvidence;
  const importEvidence: NonNullable<TerminalBenchOfficialCampaignHarborExecutorOptions["importEvidence"]> =
    async (input) => {
      await finalizeTerminalBenchOfficialCampaignHarborGraderEnvelopes(
        input.runDir,
        input.manifest
      );
      return importEvidenceSource(input);
    };
  const writeEvidence = options.writeEvidence ?? writeTerminalBenchOfficialCampaignEvidence;
  const runCommand = options.runCommand ?? spawnTerminalBenchOfficialCampaignHarbor;
  const sleep = options.sleep ?? ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const environment = await terminalBenchOfficialCampaignHarborEnvironment(
    trial,
    options.environment ?? process.env
  );
  const inheritOutput = (options.inheritOutput ?? true) && !hasTerminalBenchOfficialCampaignHarborOAuthCredentials(environment);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(
    trial.expectedRunDir,
    "job source",
    true
  );
  const syncLineagePath = createTerminalBenchOfficialCampaignHarborLineageSync(options);
  const startedAt = now();
  let initialState = await jobState(trial.expectedRunDir);
  let persistedArchiveLineage = await readTerminalBenchOfficialCampaignHarborArchiveLineage(trial);
  if (persistedArchiveLineage !== undefined) {
    const reconciled = await reconcileTerminalBenchOfficialCampaignHarborArchiveLineage({
      trial,
      lineage: persistedArchiveLineage,
      initialState,
      runtimeAgentParityFingerprint: options.runtimeAgentParityFingerprint,
      validateJob,
      importEvidence,
      syncLineagePath
    });
    initialState = reconciled.initialState;
    persistedArchiveLineage = reconciled.lineage;
  }

  let command: readonly string[];
  let operation: TerminalBenchOfficialCampaignHarborOperation;
  let archiveLineage: {
    readonly archivedRunDir: string;
    readonly previousEvidenceId: string;
  } | undefined = persistedArchiveLineage === undefined
    ? undefined
    : receiptArchiveLineage(persistedArchiveLineage);
  if (initialState === "missing") {
    if (persistedArchiveLineage === undefined) {
      await assertNoTerminalBenchOfficialCampaignHarborArchivedRecoverySiblingsBeforeNewLaunch(trial);
    }
    if (persistedArchiveLineage?.phase === "recovery_launch_dispatched") {
      throw new Error(
        `Official Harbor campaign recovery launch was durably recorded as dispatched, but its job is still missing; refusing an ambiguous duplicate launch: ${trial.expectedRunDir}. Inspect Harbor and Docker for the dispatched job, then attach or resume it only after proving its owner is dead.`
      );
    }
    assertTrustedRuntimeFingerprintForLaunch(trial, options.runtimeAgentParityFingerprint, persistedArchiveLineage?.operation ?? "new");
    command = trial.manifest.command;
    operation = persistedArchiveLineage?.operation ?? "new";
    if (persistedArchiveLineage !== undefined) {
      persistedArchiveLineage = await recordTerminalBenchOfficialCampaignHarborRecoveryLaunchDispatch(
        persistedArchiveLineage,
        syncLineagePath
      );
      archiveLineage = receiptArchiveLineage(persistedArchiveLineage);
    }
    assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(trial.manifest);
    const exitCode = await runCommand({
      executable: trial.manifest.executable,
      args: trial.manifest.args,
      environment,
      inheritOutput
    });
    if (exitCode !== 0) {
      throw new Error(`Official Harbor campaign trial exited ${exitCode}: ${trial.id}`);
    }
    await waitForTerminalBenchOfficialCampaignHarborCompletion(trial.expectedRunDir, jobState, sleep, options.pollIntervalMs);
  } else {
    await validateJob({ manifest: trial.manifest, jobPath: trial.expectedRunDir });
    if (initialState === "completed") {
      const recoveredEvidence = await importEvidence({ runDir: trial.expectedRunDir, manifest: trial.manifest });
      command = trial.manifest.command;
      if (classifyTerminalBenchOfficialCampaignRetryableFailure(recoveredEvidence) !== undefined) {
        await assertNoSecondTerminalBenchOfficialCampaignHarborRecovery(trial, persistedArchiveLineage);
        assertTrustedRuntimeFingerprintForLaunch(
          trial,
          options.runtimeAgentParityFingerprint,
          "provider_transport_recovery"
        );
        persistedArchiveLineage = await persistAndArchiveTerminalBenchOfficialCampaignHarborJob({
          trial,
          operation: "provider_transport_recovery",
          previousEvidenceId: recoveredEvidence.id,
          timestamp: now(),
          importEvidence,
          syncLineagePath
        });
        archiveLineage = receiptArchiveLineage(persistedArchiveLineage);
        operation = "provider_transport_recovery";
        persistedArchiveLineage = await recordTerminalBenchOfficialCampaignHarborRecoveryLaunchDispatch(
          persistedArchiveLineage,
          syncLineagePath
        );
        assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(trial.manifest);
        const exitCode = await runCommand({
          executable: trial.manifest.executable,
          args: trial.manifest.args,
          environment,
          inheritOutput
        });
        if (exitCode !== 0) {
          throw new Error(`Official Harbor campaign provider transport recovery exited ${exitCode}: ${trial.id}`);
        }
        await waitForTerminalBenchOfficialCampaignHarborCompletion(trial.expectedRunDir, jobState, sleep, options.pollIntervalMs);
      } else if (requiresAgentParityRecovery(trial.manifest, recoveredEvidence)) {
        await assertNoSecondTerminalBenchOfficialCampaignHarborRecovery(trial, persistedArchiveLineage);
        assertTrustedRuntimeFingerprintForLaunch(
          trial,
          options.runtimeAgentParityFingerprint,
          "agent_parity_recovery"
        );
        persistedArchiveLineage = await persistAndArchiveTerminalBenchOfficialCampaignHarborJob({
          trial,
          operation: "agent_parity_recovery",
          previousEvidenceId: recoveredEvidence.id,
          timestamp: now(),
          importEvidence,
          syncLineagePath
        });
        archiveLineage = receiptArchiveLineage(persistedArchiveLineage);
        operation = "agent_parity_recovery";
        persistedArchiveLineage = await recordTerminalBenchOfficialCampaignHarborRecoveryLaunchDispatch(
          persistedArchiveLineage,
          syncLineagePath
        );
        assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(trial.manifest);
        const exitCode = await runCommand({
          executable: trial.manifest.executable,
          args: trial.manifest.args,
          environment,
          inheritOutput
        });
        if (exitCode !== 0) {
          throw new Error(`Official Harbor campaign agent-parity recovery exited ${exitCode}: ${trial.id}`);
        }
        await waitForTerminalBenchOfficialCampaignHarborCompletion(trial.expectedRunDir, jobState, sleep, options.pollIntervalMs);
      } else {
        command = resumeInvocation(trial.manifest, trial.expectedRunDir).command;
        operation = "recovered";
      }
    } else {
      if (options.resumeDeadOwner !== true) {
        throw new Error(
          `Official Harbor campaign job is ${initialState}; refusing to resume without an explicit dead-owner assertion: ${trial.expectedRunDir}. Pass --resume-dead-owner only after confirming no Harbor process owns the job.`
        );
      }
      await assertTerminalBenchOfficialCampaignHarborJobOwnerDead(
        trial,
        options.proveHarborJobOwnerDead
      );
      const invocation = resumeInvocation(trial.manifest, trial.expectedRunDir);
      command = invocation.command;
      operation = persistedArchiveLineage?.operation ?? "resumed";
      assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(trial.manifest);
      const exitCode = await runCommand({
        executable: invocation.executable,
        args: invocation.args,
        environment,
        inheritOutput
      });
      if (exitCode !== 0) {
        throw new Error(`Official Harbor campaign resume exited ${exitCode}: ${trial.id}`);
      }
      await waitForTerminalBenchOfficialCampaignHarborCompletion(trial.expectedRunDir, jobState, sleep, options.pollIntervalMs);
    }
  }

  await validateJob({ manifest: trial.manifest, jobPath: trial.expectedRunDir });
  const evidence = await importEvidence({ runDir: trial.expectedRunDir, manifest: trial.manifest });
  const evidencePath = path.join(trial.expectedRunDir, "omega-official-campaign-evidence.json");
  await writeEvidence(evidencePath, evidence);
  const receipt = createTerminalBenchOfficialRunExecutionReceipt({
    manifest: trial.manifest,
    command,
    startedAt,
    endedAt: now(),
    // A recovered job's zero means Harbor's persisted completed result was
    // observed, not that this process re-ran it; the metadata makes that clear.
    exitCode: 0,
    expectedRunDir: trial.expectedRunDir,
    importAttempted: true,
    evidence,
    evidencePath,
    metadata: {
      source: "@omega/bench official campaign",
      operation,
      recoveredExistingHarborJob: operation === "recovered",
      providerTransportRecovery: operation === "provider_transport_recovery",
      agentParityRecovery: operation === "agent_parity_recovery",
      ...(archiveLineage ?? {}),
      importedFromOfficialHarborArtifacts: true
    }
  });
  return { receipt, evidence };
}

async function persistAndArchiveTerminalBenchOfficialCampaignHarborJob(input: {
  readonly trial: TerminalBenchOfficialCampaignExpandedTrial;
  readonly operation: TerminalBenchOfficialCampaignHarborRecoveryOperation;
  readonly previousEvidenceId: string;
  readonly timestamp: string;
  readonly importEvidence: NonNullable<TerminalBenchOfficialCampaignHarborExecutorOptions["importEvidence"]>;
  readonly syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync;
}): Promise<TerminalBenchOfficialCampaignHarborArchiveLineage> {
  const jobPath = input.trial.expectedRunDir;
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(jobPath, "job source");
  const suffix = `${input.timestamp.replace(/[^A-Za-z0-9]+/g, "-")}-${randomUUID().slice(0, 8)}`;
  const archiveKind = input.operation === "provider_transport_recovery"
    ? "ungraded-provider-transport"
    : "invalid-agent-parity";
  const lineage: TerminalBenchOfficialCampaignHarborArchiveLineage = {
    protocol: OMEGA_TERMINAL_BENCH_HARBOR_ARCHIVE_LINEAGE_PROTOCOL,
    trialId: input.trial.id,
    planId: input.trial.planId,
    expectedRunDir: jobPath,
    operation: input.operation,
    archivedRunDir: `${jobPath}.${archiveKind}-${suffix}`,
    phase: "archive_planned",
    sourceEvidenceId: input.previousEvidenceId,
    previousEvidenceId: null,
    createdAt: input.timestamp
  };
  assertTerminalBenchOfficialCampaignHarborArchiveLineagePath(input.trial, lineage.archivedRunDir);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(
    lineage.archivedRunDir,
    "job archive",
    true
  );
  await createTerminalBenchOfficialCampaignHarborArchiveLineage(lineage, input.syncLineagePath);
  await rename(jobPath, lineage.archivedRunDir);
  await input.syncLineagePath("directory", path.dirname(jobPath));
  return finalizeTerminalBenchOfficialCampaignHarborArchiveLineage(
    input.trial,
    lineage,
    input.importEvidence,
    input.syncLineagePath
  );
}

async function assertNoSecondTerminalBenchOfficialCampaignHarborRecovery(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  lineage: TerminalBenchOfficialCampaignHarborArchiveLineage | undefined
): Promise<void> {
  if (lineage !== undefined) {
    throw new Error(
      `Official Harbor campaign archive lineage already records ${lineage.operation}; refusing a second recovery that would replace history: ${trial.id}`
    );
  }
  const archivedSiblings = await findTerminalBenchOfficialCampaignHarborArchivedRecoverySiblings(trial);
  if (archivedSiblings.length > 0) {
    throw new Error(
      `Official Harbor campaign found archived recovery siblings without an archive lineage sidecar; refusing a second recovery: ${archivedSiblings.join(", ")}`
    );
  }
}

async function assertNoTerminalBenchOfficialCampaignHarborArchivedRecoverySiblingsBeforeNewLaunch(
  trial: TerminalBenchOfficialCampaignExpandedTrial
): Promise<void> {
  const archivedSiblings = await findTerminalBenchOfficialCampaignHarborArchivedRecoverySiblings(trial);
  if (archivedSiblings.length > 0) {
    throw new Error(
      `Official Harbor campaign found archived recovery siblings without an archive lineage sidecar while its expected job directory is missing; refusing an ambiguous duplicate launch: ${archivedSiblings.join(", ")}`
    );
  }
}

async function findTerminalBenchOfficialCampaignHarborArchivedRecoverySiblings(
  trial: TerminalBenchOfficialCampaignExpandedTrial
): Promise<string[]> {
  const parent = path.dirname(trial.expectedRunDir);
  const jobName = path.basename(trial.expectedRunDir);
  const recoveryPrefixes = [
    `${jobName}.ungraded-provider-transport-`,
    `${jobName}.invalid-agent-parity-`
  ];
  const entries = await readdir(parent);
  return entries
    .filter((entry) => recoveryPrefixes.some((prefix) => entry.startsWith(prefix)))
    .map((entry) => path.join(parent, entry));
}

function assertTrustedRuntimeFingerprintForLaunch(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  runtimeAgentParityFingerprint: string | undefined,
  operation: "new" | TerminalBenchOfficialCampaignHarborRecoveryOperation
): void {
  const expected = trial.expectedAgentParityFingerprint;
  if (expected === undefined) {
    throw new Error(
      `Official Harbor campaign ${operation} requires a campaign-pinned expected runtime fingerprint: ${trial.id}`
    );
  }
  if (runtimeAgentParityFingerprint === undefined) {
    throw new Error(
      `Official Harbor campaign ${operation} requires the installed runtime fingerprint to be explicitly supplied: ${trial.id}`
    );
  }
  if (runtimeAgentParityFingerprint !== expected) {
    throw new Error(
      `Official Harbor campaign ${operation} runtime fingerprint mismatch: expected ${expected}, received ${runtimeAgentParityFingerprint}.`
    );
  }
}

async function reconcileTerminalBenchOfficialCampaignHarborArchiveLineage(input: {
  readonly trial: TerminalBenchOfficialCampaignExpandedTrial;
  readonly lineage: TerminalBenchOfficialCampaignHarborArchiveLineage;
  readonly initialState: TerminalBenchOfficialCampaignHarborJobState;
  readonly runtimeAgentParityFingerprint: string | undefined;
  readonly validateJob: NonNullable<TerminalBenchOfficialCampaignHarborExecutorOptions["validateJob"]>;
  readonly importEvidence: NonNullable<TerminalBenchOfficialCampaignHarborExecutorOptions["importEvidence"]>;
  readonly syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync;
}): Promise<{
  readonly initialState: TerminalBenchOfficialCampaignHarborJobState;
  readonly lineage: TerminalBenchOfficialCampaignHarborArchiveLineage;
}> {
  assertTerminalBenchOfficialCampaignHarborArchiveLineagePath(input.trial, input.lineage.archivedRunDir);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(
    input.lineage.archivedRunDir,
    "job archive",
    true
  );
  if (await pathExists(input.lineage.archivedRunDir)) {
    await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(input.lineage.archivedRunDir, "job archive");
    const lineage = await finalizeTerminalBenchOfficialCampaignHarborArchiveLineage(
      input.trial,
      input.lineage,
      input.importEvidence,
      input.syncLineagePath
    );
    return { initialState: input.initialState, lineage };
  }
  if (input.lineage.phase !== "archive_planned") {
    throw new Error(
      `Official Harbor campaign archived lineage points to a missing archive: ${input.lineage.archivedRunDir}`
    );
  }
  if (input.initialState !== "completed") {
    throw new Error(
      `Official Harbor campaign archive lineage is inconsistent; neither a completed source job nor its archive is available: ${archiveLineagePath(input.trial.expectedRunDir)}`
    );
  }
  await input.validateJob({ manifest: input.trial.manifest, jobPath: input.trial.expectedRunDir });
  const previousEvidence = await input.importEvidence({
    runDir: input.trial.expectedRunDir,
    manifest: input.trial.manifest
  });
  if (previousEvidence.id !== input.lineage.sourceEvidenceId) {
    throw new Error(
      `Official Harbor campaign archive lineage source evidence mismatch: expected ${input.lineage.sourceEvidenceId}, received ${previousEvidence.id}.`
    );
  }
  assertTerminalBenchOfficialCampaignHarborArchiveRecoveryReason(
    input.trial,
    input.lineage.operation,
    previousEvidence
  );
  assertTrustedRuntimeFingerprintForLaunch(
    input.trial,
    input.runtimeAgentParityFingerprint,
    input.lineage.operation
  );
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(input.trial.expectedRunDir, "job source");
  await rename(input.trial.expectedRunDir, input.lineage.archivedRunDir);
  await input.syncLineagePath("directory", path.dirname(input.trial.expectedRunDir));
  const lineage = await finalizeTerminalBenchOfficialCampaignHarborArchiveLineage(
    input.trial,
    input.lineage,
    input.importEvidence,
    input.syncLineagePath
  );
  return { initialState: "missing", lineage };
}

async function finalizeTerminalBenchOfficialCampaignHarborArchiveLineage(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  lineage: TerminalBenchOfficialCampaignHarborArchiveLineage,
  importEvidence: NonNullable<TerminalBenchOfficialCampaignHarborExecutorOptions["importEvidence"]>,
  syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync
): Promise<TerminalBenchOfficialCampaignHarborArchiveLineage> {
  assertTerminalBenchOfficialCampaignHarborArchiveLineagePath(trial, lineage.archivedRunDir);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(lineage.archivedRunDir, "job archive");
  const archivedEvidence = await importEvidence({
    runDir: lineage.archivedRunDir,
    manifest: trial.manifest
  });
  assertTerminalBenchOfficialCampaignHarborArchiveRecoveryReason(trial, lineage.operation, archivedEvidence);
  if (lineage.phase !== "archive_planned") {
    if (archivedEvidence.id !== lineage.previousEvidenceId) {
      throw new Error(
        `Official Harbor campaign archived evidence mismatch: expected ${lineage.previousEvidenceId}, received ${archivedEvidence.id}.`
      );
    }
    return lineage;
  }
  const finalized: TerminalBenchOfficialCampaignHarborArchiveLineage = {
    ...lineage,
    phase: "archived",
    previousEvidenceId: archivedEvidence.id
  };
  await replaceTerminalBenchOfficialCampaignHarborArchiveLineage(lineage, finalized, syncLineagePath);
  if (archivedEvidence.id !== finalized.previousEvidenceId) {
    throw new Error(`Official Harbor campaign archived evidence was not bound to lineage: ${trial.id}`);
  }
  return finalized;
}

async function createTerminalBenchOfficialCampaignHarborArchiveLineage(
  lineage: TerminalBenchOfficialCampaignHarborArchiveLineage,
  syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync
): Promise<void> {
  const outputPath = archiveLineagePath(lineage.expectedRunDir);
  assertTerminalBenchOfficialCampaignHarborArchiveLineagePathFromExpectedRunDir(lineage.expectedRunDir, outputPath);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(outputPath, "archive lineage", true);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeTerminalBenchOfficialCampaignHarborDurableFile(
    outputPath,
    `${JSON.stringify(lineage, null, 2)}\n`,
    "wx",
    syncLineagePath
  );
}

async function recordTerminalBenchOfficialCampaignHarborRecoveryLaunchDispatch(
  archived: TerminalBenchOfficialCampaignHarborArchiveLineage,
  syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync
): Promise<TerminalBenchOfficialCampaignHarborArchiveLineage> {
  if (archived.phase !== "archived") {
    throw new Error(
      `Official Harbor campaign recovery launch cannot be dispatched from lineage phase ${archived.phase}: ${archived.expectedRunDir}`
    );
  }
  const dispatched: TerminalBenchOfficialCampaignHarborArchiveLineage = {
    ...archived,
    phase: "recovery_launch_dispatched"
  };
  await replaceTerminalBenchOfficialCampaignHarborArchiveLineage(
    archived,
    dispatched,
    syncLineagePath
  );
  return dispatched;
}

async function replaceTerminalBenchOfficialCampaignHarborArchiveLineage(
  currentLineage: TerminalBenchOfficialCampaignHarborArchiveLineage,
  replacement: TerminalBenchOfficialCampaignHarborArchiveLineage,
  syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync
): Promise<void> {
  const outputPath = archiveLineagePath(currentLineage.expectedRunDir);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(outputPath, "archive lineage");
  let current: unknown;
  try {
    current = JSON.parse(await readFile(outputPath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Official Harbor campaign archive lineage is unreadable before replacement: ${outputPath}`, { cause: error });
  }
  if (JSON.stringify(current) !== JSON.stringify(currentLineage)) {
    throw new Error(`Official Harbor campaign archive lineage changed before replacement: ${outputPath}`);
  }
  await writeTerminalBenchOfficialCampaignHarborArchiveLineage(replacement, syncLineagePath);
}

function assertTerminalBenchOfficialCampaignHarborArchiveRecoveryReason(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  operation: TerminalBenchOfficialCampaignHarborRecoveryOperation,
  evidence: TerminalBenchOfficialRunEvidence
): void {
  const recoveryStillRequired = operation === "provider_transport_recovery"
    ? classifyTerminalBenchOfficialCampaignRetryableFailure(evidence) !== undefined
    : requiresAgentParityRecovery(trial.manifest, evidence);
  if (!recoveryStillRequired) {
    throw new Error(
      `Official Harbor campaign archive lineage no longer matches its recovery reason: ${trial.id}`
    );
  }
}

async function writeTerminalBenchOfficialCampaignHarborArchiveLineage(
  lineage: TerminalBenchOfficialCampaignHarborArchiveLineage,
  syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync
): Promise<void> {
  const outputPath = archiveLineagePath(lineage.expectedRunDir);
  assertTerminalBenchOfficialCampaignHarborArchiveLineagePathFromExpectedRunDir(lineage.expectedRunDir, outputPath);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(outputPath, "archive lineage");
  await mkdir(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeTerminalBenchOfficialCampaignHarborDurableFile(
      temporaryPath,
      `${JSON.stringify(lineage, null, 2)}\n`,
      "wx",
      syncLineagePath
    );
    await rename(temporaryPath, outputPath);
    await syncLineagePath("directory", path.dirname(outputPath));
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function readTerminalBenchOfficialCampaignHarborArchiveLineage(
  trial: TerminalBenchOfficialCampaignExpandedTrial
): Promise<TerminalBenchOfficialCampaignHarborArchiveLineage | undefined> {
  const lineagePath = archiveLineagePath(trial.expectedRunDir);
  assertTerminalBenchOfficialCampaignHarborArchiveLineagePathFromExpectedRunDir(trial.expectedRunDir, lineagePath);
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(lineagePath, "archive lineage", true);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(lineagePath, "utf8")) as unknown;
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw new Error(`Official Harbor campaign archive lineage is unreadable: ${lineagePath}`, { cause: error });
  }
  const operation = isRecord(raw) ? raw.operation : undefined;
  const expectedArchivePrefix = operation === "provider_transport_recovery"
    ? `${trial.expectedRunDir}.ungraded-provider-transport-`
    : `${trial.expectedRunDir}.invalid-agent-parity-`;
  if (
    !isRecord(raw) ||
    raw.protocol !== OMEGA_TERMINAL_BENCH_HARBOR_ARCHIVE_LINEAGE_PROTOCOL ||
    raw.trialId !== trial.id ||
    raw.planId !== trial.planId ||
    raw.expectedRunDir !== trial.expectedRunDir ||
    (operation !== "provider_transport_recovery" && operation !== "agent_parity_recovery") ||
    !nonEmptyString(raw.archivedRunDir) ||
    (raw.phase !== "archive_planned" && raw.phase !== "archived" && raw.phase !== "recovery_launch_dispatched") ||
    !nonEmptyString(raw.sourceEvidenceId) ||
    (raw.phase === "archive_planned" && raw.previousEvidenceId !== null) ||
    (raw.phase !== "archive_planned" && !nonEmptyString(raw.previousEvidenceId)) ||
    !nonEmptyString(raw.createdAt)
  ) {
    throw new Error(`Official Harbor campaign archive lineage is invalid or does not match the trial: ${lineagePath}`);
  }
  assertTerminalBenchOfficialCampaignHarborArchiveLineagePath(trial, raw.archivedRunDir);
  if (!path.basename(raw.archivedRunDir).startsWith(path.basename(expectedArchivePrefix))) {
    throw new Error(`Official Harbor campaign archive lineage archive is not an expected direct sibling: ${raw.archivedRunDir}`);
  }
  return raw as unknown as TerminalBenchOfficialCampaignHarborArchiveLineage;
}

function receiptArchiveLineage(
  lineage: TerminalBenchOfficialCampaignHarborArchiveLineage
): { readonly archivedRunDir: string; readonly previousEvidenceId: string } {
  if (lineage.phase === "archive_planned" || !nonEmptyString(lineage.previousEvidenceId)) {
    throw new Error(`Official Harbor campaign archive lineage is not finalized: ${lineage.expectedRunDir}`);
  }
  return {
    archivedRunDir: lineage.archivedRunDir,
    previousEvidenceId: lineage.previousEvidenceId
  };
}

function archiveLineagePath(jobPath: string): string {
  return `${jobPath}.omega-archive-lineage.json`;
}

type TerminalBenchOfficialCampaignHarborLineageSync = (
  kind: "file" | "directory",
  targetPath: string
) => Promise<void>;

function createTerminalBenchOfficialCampaignHarborLineageSync(
  options: TerminalBenchOfficialCampaignHarborExecutorOptions
): TerminalBenchOfficialCampaignHarborLineageSync {
  return async (kind, targetPath) => {
    let handle;
    try {
      handle = await open(targetPath, "r");
      await handle.sync();
    } catch (error) {
      throw new Error(
        `Official Harbor campaign could not durably sync archive lineage ${kind}: ${targetPath}`,
        { cause: error }
      );
    } finally {
      await handle?.close();
    }
    options.onLineageDurabilitySync?.({ kind, path: targetPath });
  };
}

async function writeTerminalBenchOfficialCampaignHarborDurableFile(
  outputPath: string,
  content: string,
  flag: "wx",
  syncLineagePath: TerminalBenchOfficialCampaignHarborLineageSync
): Promise<void> {
  let handle;
  try {
    handle = await open(outputPath, flag);
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    throw new Error(`Official Harbor campaign could not durably write archive lineage: ${outputPath}`, { cause: error });
  } finally {
    await handle?.close();
  }
  // The file must reach stable storage before the parent directory records it.
  await syncLineagePath("file", outputPath);
  await syncLineagePath("directory", path.dirname(outputPath));
}

function assertTerminalBenchOfficialCampaignHarborArchiveLineagePathFromExpectedRunDir(
  expectedRunDir: string,
  lineagePath: string
): void {
  const expected = path.resolve(expectedRunDir);
  const lineage = path.resolve(lineagePath);
  if (
    expectedRunDir !== expected ||
    path.normalize(expectedRunDir) !== expectedRunDir ||
    lineagePath !== lineage ||
    path.normalize(lineagePath) !== lineagePath ||
    path.dirname(lineage) !== path.dirname(expected) ||
    path.basename(lineage) !== `${path.basename(expected)}.omega-archive-lineage.json`
  ) {
    throw new Error(`Official Harbor campaign archive lineage path is not a normalized direct sibling: ${lineagePath}`);
  }
}

function assertTerminalBenchOfficialCampaignHarborArchiveLineagePath(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  archivedRunDir: string
): void {
  const expected = path.resolve(trial.expectedRunDir);
  const archive = path.resolve(archivedRunDir);
  const archivePrefix = path.basename(trial.expectedRunDir);
  if (
    trial.expectedRunDir !== expected ||
    path.normalize(trial.expectedRunDir) !== trial.expectedRunDir ||
    archivedRunDir !== archive ||
    path.normalize(archivedRunDir) !== archivedRunDir ||
    path.dirname(archive) !== path.dirname(expected) ||
    !path.basename(archive).startsWith(`${archivePrefix}.`) ||
    archive === expected
  ) {
    throw new Error(`Official Harbor campaign archive path is not a normalized direct sibling: ${archivedRunDir}`);
  }
}

async function assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(
  targetPath: string,
  label: string,
  allowMissing = false
): Promise<void> {
  try {
    if ((await lstat(targetPath)).isSymbolicLink()) {
      throw new Error(`Official Harbor campaign ${label} must not be a symbolic link: ${targetPath}`);
    }
  } catch (error) {
    if (allowMissing && isMissingFileError(error)) {
      return;
    }
    throw error;
  }
}

async function acquireTerminalBenchOfficialCampaignHarborJobClaim(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  resumeDeadOwner: boolean,
  acquiredAt: string
): Promise<TerminalBenchOfficialCampaignHarborJobClaim> {
  const claimPath = harborJobClaimPath(trial.expectedRunDir);
  await mkdir(path.dirname(claimPath), { recursive: true });
  const owner: TerminalBenchOfficialCampaignHarborJobClaimOwner = {
    protocol: OMEGA_TERMINAL_BENCH_HARBOR_JOB_CLAIM_PROTOCOL,
    trialId: trial.id,
    expectedRunDir: trial.expectedRunDir,
    pid: process.pid,
    hostname: hostname(),
    token: randomUUID(),
    acquiredAt
  };
  try {
    await writeTerminalBenchOfficialCampaignHarborJobClaim(claimPath, owner);
    return { path: claimPath, token: owner.token };
  } catch (error) {
    if (!isAlreadyExistsError(error)) {
      throw error;
    }
  }
  if (!resumeDeadOwner) {
    throw new Error(
      `Official Harbor campaign job is claimed: ${claimPath}. Refuse concurrent launch from another campaign state path.`
    );
  }
  return replaceDeadTerminalBenchOfficialCampaignHarborJobClaim(trial, claimPath, owner);
}

async function replaceDeadTerminalBenchOfficialCampaignHarborJobClaim(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  claimPath: string,
  replacement: TerminalBenchOfficialCampaignHarborJobClaimOwner
): Promise<TerminalBenchOfficialCampaignHarborJobClaim> {
  const recoveryClaimPath = `${claimPath}.recovery`;
  const temporaryPath = `${claimPath}.${process.pid}.${replacement.token}.replacement`;
  let recoveryClaim: TerminalBenchOfficialCampaignHarborJobClaim | undefined;
  try {
    const current = await readTerminalBenchOfficialCampaignHarborJobClaimOwner(claimPath, trial);
    if (current.hostname !== hostname()) {
      throw new Error(
        `Official Harbor campaign job claim belongs to ${current.hostname}; this host cannot prove that owner ${current.pid} is dead: ${claimPath}`
      );
    }
    if (isLocalProcessAlive(current.pid)) {
      throw new Error(
        `Official Harbor campaign job claim still has a live owner process ${current.pid}: ${claimPath}`
      );
    }
    recoveryClaim = await acquireTerminalBenchOfficialCampaignHarborDeadOwnerRecoveryClaim(
      trial,
      recoveryClaimPath,
      replacement
    );
    // A concurrent recovery may have replaced the main claim while this process
    // waited for the owner-bound recovery claim. Re-prove ownership before it
    // can replace anything.
    const currentAfterRecoveryClaim = await readTerminalBenchOfficialCampaignHarborJobClaimOwner(claimPath, trial);
    if (currentAfterRecoveryClaim.hostname !== hostname() || isLocalProcessAlive(currentAfterRecoveryClaim.pid)) {
      throw new Error(
        `Official Harbor campaign job claim changed while acquiring dead-owner recovery: ${claimPath}`
      );
    }
    await writeTerminalBenchOfficialCampaignHarborJobClaim(temporaryPath, replacement);
    // POSIX rename replaces the dead claim atomically, so there is no unclaimed
    // interval in which a third process can launch the same Harbor job.
    await rename(temporaryPath, claimPath);
    return { path: claimPath, token: replacement.token };
  } finally {
    await rm(temporaryPath, { force: true });
    if (recoveryClaim !== undefined) {
      await releaseTerminalBenchOfficialCampaignHarborJobClaim(recoveryClaim);
    }
  }
}

async function acquireTerminalBenchOfficialCampaignHarborDeadOwnerRecoveryClaim(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  recoveryClaimPath: string,
  replacement: TerminalBenchOfficialCampaignHarborJobClaimOwner
): Promise<TerminalBenchOfficialCampaignHarborJobClaim> {
  for (;;) {
    try {
      await writeTerminalBenchOfficialCampaignHarborJobClaim(recoveryClaimPath, replacement);
      return { path: recoveryClaimPath, token: replacement.token };
    } catch (error) {
      if (!isAlreadyExistsError(error)) {
        if (isDirectoryError(error)) {
          throw legacyTerminalBenchOfficialCampaignHarborRecoveryClaimError(recoveryClaimPath);
        }
        throw error;
      }
    }
    const recoveryClaimStats = await lstat(recoveryClaimPath);
    if (recoveryClaimStats.isDirectory()) {
      throw legacyTerminalBenchOfficialCampaignHarborRecoveryClaimError(recoveryClaimPath);
    }
    if (recoveryClaimStats.isSymbolicLink()) {
      throw new Error(`Official Harbor campaign dead-owner recovery claim must not be a symbolic link: ${recoveryClaimPath}`);
    }
    const current = await readTerminalBenchOfficialCampaignHarborJobClaimOwner(recoveryClaimPath, trial);
    if (current.hostname !== hostname()) {
      throw new Error(
        `Official Harbor campaign recovery claim belongs to ${current.hostname}; this host cannot prove that owner ${current.pid} is dead: ${recoveryClaimPath}`
      );
    }
    if (isLocalProcessAlive(current.pid)) {
      throw new Error(
        `Official Harbor campaign recovery claim still has a live owner process ${current.pid}: ${recoveryClaimPath}`
      );
    }
    await removeTerminalBenchOfficialCampaignHarborJobClaimOwnedBy(recoveryClaimPath, current.token);
  }
}

function legacyTerminalBenchOfficialCampaignHarborRecoveryClaimError(recoveryClaimPath: string): Error {
  return new Error(
    `Official Harbor campaign found a legacy bare recovery lock whose owner cannot be proven dead; refusing to delete it: ${recoveryClaimPath}. Confirm that no campaign recovery process owns this lock, then remove it manually before retrying with --resume-dead-owner.`
  );
}

async function releaseTerminalBenchOfficialCampaignHarborJobClaim(
  claim: TerminalBenchOfficialCampaignHarborJobClaim
): Promise<void> {
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(claim.path, "job claim");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(claim.path, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Official Harbor campaign job claim became unreadable before release: ${claim.path}`, { cause: error });
  }
  if (!isRecord(raw) || raw.token !== claim.token) {
    throw new Error(`Official Harbor campaign job claim ownership changed before release: ${claim.path}`);
  }
  await rm(claim.path);
}

async function removeTerminalBenchOfficialCampaignHarborJobClaimOwnedBy(
  claimPath: string,
  token: string
): Promise<void> {
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(claimPath, "job claim");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(claimPath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Official Harbor campaign job claim became unreadable during recovery: ${claimPath}`, { cause: error });
  }
  if (!isRecord(raw) || raw.token !== token) {
    throw new Error(`Official Harbor campaign job claim ownership changed during recovery: ${claimPath}`);
  }
  await rm(claimPath);
}

async function writeTerminalBenchOfficialCampaignHarborJobClaim(
  claimPath: string,
  owner: TerminalBenchOfficialCampaignHarborJobClaimOwner
): Promise<void> {
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(claimPath, "job claim", true);
  await writeFile(claimPath, `${JSON.stringify(owner)}\n`, { encoding: "utf8", flag: "wx" });
}

async function readTerminalBenchOfficialCampaignHarborJobClaimOwner(
  claimPath: string,
  trial: TerminalBenchOfficialCampaignExpandedTrial
): Promise<TerminalBenchOfficialCampaignHarborJobClaimOwner> {
  await assertTerminalBenchOfficialCampaignHarborPathIsNotSymlink(claimPath, "job claim");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(claimPath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Official Harbor campaign job claim is unreadable; refusing automatic dead-owner recovery: ${claimPath}`,
      { cause: error }
    );
  }
  if (
    !isRecord(raw) ||
    raw.protocol !== OMEGA_TERMINAL_BENCH_HARBOR_JOB_CLAIM_PROTOCOL ||
    raw.trialId !== trial.id ||
    raw.expectedRunDir !== trial.expectedRunDir ||
    !Number.isInteger(raw.pid) ||
    Number(raw.pid) < 1 ||
    !nonEmptyString(raw.hostname) ||
    !nonEmptyString(raw.token) ||
    !nonEmptyString(raw.acquiredAt)
  ) {
    throw new Error(
      `Official Harbor campaign job claim is invalid or belongs to another trial; refusing automatic dead-owner recovery: ${claimPath}`
    );
  }
  return raw as unknown as TerminalBenchOfficialCampaignHarborJobClaimOwner;
}

function isLocalProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === "ESRCH") {
      return false;
    }
    if (isRecord(error) && error.code === "EPERM") {
      return true;
    }
    throw error;
  }
}

async function assertTerminalBenchOfficialCampaignHarborJobOwnerDead(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  proveHarborJobOwnerDead: TerminalBenchOfficialCampaignHarborExecutorOptions["proveHarborJobOwnerDead"]
): Promise<void> {
  if (proveHarborJobOwnerDead === undefined) {
    throw new Error(
      `Official Harbor campaign cannot prove that the unfinished Harbor job/process is dead; refusing to resume: ${trial.expectedRunDir}`
    );
  }
  if (!await proveHarborJobOwnerDead({ trial, jobPath: trial.expectedRunDir })) {
    throw new Error(
      `Official Harbor campaign ownership proof did not establish that the unfinished Harbor job/process is dead; refusing to resume: ${trial.expectedRunDir}`
    );
  }
}

function harborJobClaimPath(jobPath: string): string {
  return `${jobPath}.omega-campaign-claim`;
}

function requiresAgentParityRecovery(
  manifest: TerminalBenchOfficialRunManifest,
  evidence: TerminalBenchOfficialRunEvidence
): boolean {
  const required = manifest.agentKwargs?.some((entry) => /^omega_agent_parity\s*=\s*1\s*$/.test(entry)) === true;
  return required && (
    evidence.summary.agentParityStatus !== "passed" ||
    evidence.integrity.agentParity.status !== "passed"
  );
}

export async function readTerminalBenchOfficialCampaignHarborJobState(
  jobPath: string
): Promise<TerminalBenchOfficialCampaignHarborJobState> {
  try {
    const raw = JSON.parse(await readFile(path.join(jobPath, "result.json"), "utf8")) as unknown;
    if (!isRecord(raw)) {
      return "running";
    }
    return nonEmptyString(raw.finished_at) ? "completed" : "running";
  } catch (error) {
    if (isMissingFileError(error)) {
      return await pathExists(jobPath) ? "pending" : "missing";
    }
    // A malformed result belongs to this job and must not trigger a fresh run.
    return "running";
  }
}

export async function waitForTerminalBenchOfficialCampaignHarborCompletion(
  jobPath: string,
  jobState: (jobPath: string) => Promise<TerminalBenchOfficialCampaignHarborJobState> =
    readTerminalBenchOfficialCampaignHarborJobState,
  sleep: (milliseconds: number) => Promise<void> =
    (milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
  pollIntervalMs = 250
): Promise<void> {
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1) {
    throw new Error("Official campaign Harbor pollIntervalMs must be a positive integer.");
  }
  for (;;) {
    const current = await jobState(jobPath);
    if (current === "completed") {
      return;
    }
    if (current === "missing") {
      throw new Error(`Official Harbor campaign job disappeared while waiting: ${jobPath}`);
    }
    await sleep(pollIntervalMs);
  }
}

async function finalizeTerminalBenchOfficialCampaignHarborGraderEnvelopes(
  runDir: string,
  manifest: TerminalBenchOfficialRunManifest
): Promise<void> {
  if (!requiresAlphaParity(manifest)) {
    return;
  }
  await assertTerminalBenchOfficialCampaignHarborTrustedDirectory(runDir, "grader run");
  const entries = await readdir(runDir, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Official Harbor campaign grader run contains an untrusted symbolic link: ${path.join(runDir, entry.name)}`
      );
    }
    if (!entry.isDirectory()) {
      continue;
    }
    const trialDir = path.join(runDir, entry.name);
    await assertTerminalBenchOfficialCampaignHarborTrustedDirectory(trialDir, "grader trial");
    const trialResultPath = path.join(trialDir, "result.json");
    const trialResult = await readOptionalTerminalBenchOfficialCampaignHarborTrustedJson(
      trialResultPath,
      "official grader result"
    );
    if (trialResult === undefined) {
      continue;
    }
    const agentDir = path.join(trialDir, "agent");
    const bridgeResultPath = path.join(agentDir, "omega-tb-result.json");
    const bridgeResult = await terminalBenchOfficialCampaignHarborTrustedDirectoryExists(
      agentDir,
      "grader agent"
    )
      ? await readOptionalTerminalBenchOfficialCampaignHarborTrustedJson(
          bridgeResultPath,
          "non-authoritative agent bridge result"
        )
      : undefined;
    if (
      bridgeResult !== undefined &&
      (
        terminalBenchOfficialCampaignHarborHandoff(
          bridgeResult.value,
          bridgeResultPath
        ) !== undefined ||
        Object.prototype.hasOwnProperty.call(bridgeResult.value, "agent_parity") ||
        Object.prototype.hasOwnProperty.call(bridgeResult.value, "agentParity")
      )
    ) {
      throw new Error(
        `Official Harbor campaign rejects container-writable agent/omega-tb-result.json as parity authority: ${bridgeResultPath}`
      );
    }

    const officialTrialName = nonEmptyString(trialResult.value.trial_name)
      ? trialResult.value.trial_name
      : undefined;
    const verifierResult = isRecord(trialResult.value.verifier_result)
      ? trialResult.value.verifier_result
      : undefined;
    const rewards = isRecord(verifierResult?.rewards)
      ? verifierResult.rewards
      : undefined;
    const reward = typeof rewards?.reward === "number" && Number.isFinite(rewards.reward)
      ? rewards.reward
      : undefined;
    if (
      rewards === undefined ||
      reward === undefined ||
      reward <= 0 ||
      !terminalBenchOfficialCampaignHarborResolvedPass(trialResult.value)
    ) {
      continue;
    }
    if (verifierResult === undefined) {
      throw new Error(
        `Official Harbor campaign resolved grader result has no verifier_result object: ${trialResultPath}`
      );
    }
    if (
      manifest.datasetPath === undefined ||
      manifest.taskIds.length !== 1 ||
      manifest.taskIds[0] === undefined
    ) {
      throw new Error(
        `Official Harbor campaign host-authenticated handoff requires one local dataset task: ${trialResultPath}`
      );
    }
    const expectedReleaseTask = await createTerminalBenchReleaseTaskBinding({
      datasetPath: manifest.datasetPath,
      datasetVersion: manifest.datasetVersion ?? "",
      taskId: manifest.taskIds[0]
    });
    let hostHandoff;
    try {
      hostHandoff = await readOptionalTerminalBenchHostAuthenticatedHandoff({
        trialDir,
        expectedTrialName: entry.name,
        expectedReleaseTask: {
          taskId: expectedReleaseTask.taskId,
          taskBindingSha256: expectedReleaseTask.taskBindingSha256
        }
      });
    } catch (error) {
      const detail = error instanceof Error ? `: ${error.message}` : "";
      throw new Error(
        `Official Harbor campaign rejected its host-authenticated official-grader handoff${detail}: ${trialDir}`,
        { cause: error }
      );
    }
    if (hostHandoff === undefined) {
      throw new Error(
        `Official Harbor campaign resolved a pending official-grader run without its parent-owned host sidecar: ${trialDir}`
      );
    }
    const archive = hostHandoff.archive;
    const runtime = archive.officialGrader.runtime;
    if (
      !terminalBenchOfficialCampaignHarborTaskIdentityMatches(
        trialResult.value,
        manifest.datasetPath,
        expectedReleaseTask.taskId
      ) ||
      officialTrialName !== runtime.trialName ||
      officialTrialName !== entry.name
    ) {
      throw new Error(
        `Official Harbor campaign host handoff does not match the graded task or trial identity: ${trialResultPath}`
      );
    }
    await validateTerminalBenchOfficialCampaignPrivateVerifierAuthority({
      runDir,
      trialName: entry.name,
      manifest,
      expectedTaskId: expectedReleaseTask.taskId,
      expectedTaskBindingSha256: expectedReleaseTask.taskBindingSha256,
      expectedContainerId: runtime.containerId,
      expectedImageId: runtime.imageId,
      expectedRewards: rewards
    });

    const envelope = {
      protocol: OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_RESULT_PROTOCOL,
      authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_AUTHORITY,
      status: "passed",
      handoffFingerprint: archive.handoffFingerprint,
      taskId: archive.release.taskId,
      taskBindingSha256: archive.release.taskBindingSha256,
      trialName: runtime.trialName,
      containerId: runtime.containerId,
      imageId: runtime.imageId,
      runtimeBindingSha256: runtime.runtimeBindingSha256
    } as const;
    const rawMetadata = verifierResult.metadata;
    if (rawMetadata !== undefined && !isRecord(rawMetadata)) {
      throw new Error(
        `Official Harbor campaign verifier_result.metadata is not an object: ${trialResultPath}`
      );
    }
    const metadata = rawMetadata ?? {};
    const existingHandoff = terminalBenchOfficialCampaignHarborHandoff(
      trialResult.value,
      trialResultPath
    );
    if (
      existingHandoff !== undefined &&
      !isDeepStrictEqual(existingHandoff, archive)
    ) {
      throw new Error(
        `Official Harbor campaign will not overwrite a conflicting finalized handoff: ${trialResultPath}`
      );
    }
    const existingEnvelope = Object.prototype.hasOwnProperty.call(
      metadata,
      "omega_alpha_parity_official_grader"
    )
      ? metadata.omega_alpha_parity_official_grader
      : undefined;
    if (Object.prototype.hasOwnProperty.call(
      metadata,
      "omega_alpha_parity_official_grader"
    )) {
      if (
        isDeepStrictEqual(existingEnvelope, envelope) &&
        existingHandoff !== undefined
      ) {
        continue;
      }
      if (!isDeepStrictEqual(existingEnvelope, envelope)) {
        throw new Error(
          `Official Harbor campaign will not overwrite a conflicting official-grader envelope: ${trialResultPath}`
        );
      }
    }

    await replaceTerminalBenchOfficialCampaignHarborTrustedJson(
      trialResultPath,
      trialResult.content,
      {
        ...trialResult.value,
        agent_official_grader_handoff: archive,
        verifier_result: {
          ...verifierResult,
          metadata: {
            ...metadata,
            omega_alpha_parity_official_grader: envelope
          }
        }
      }
    );
  }
}

async function validateTerminalBenchOfficialCampaignPrivateVerifierAuthority(
  input: {
    readonly runDir: string;
    readonly trialName: string;
    readonly manifest: TerminalBenchOfficialRunManifest;
    readonly expectedTaskId: string;
    readonly expectedTaskBindingSha256: string;
    readonly expectedContainerId: string;
    readonly expectedImageId: string;
    readonly expectedRewards: Record<string, unknown>;
  }
): Promise<void> {
  const isolation = input.manifest.verifierIsolation;
  if (isolation === undefined) {
    throw new Error(
      "Official Harbor campaign resolved a parity result without a bound private-verifier policy."
    );
  }
  const jobsDir = path.dirname(input.runDir);
  const privateRoot = path.join(jobsDir, OMEGA_HARBOR_PRIVATE_VERIFIER_ROOT);
  const privateJobRoot = path.join(privateRoot, path.basename(input.runDir));
  const privateTrialRoot = path.join(privateJobRoot, input.trialName);
  for (const directory of [privateRoot, privateJobRoot, privateTrialRoot]) {
    await assertTerminalBenchOfficialCampaignPrivateVerifierDirectory(directory);
  }
  const authorityPath = path.join(privateTrialRoot, "authority.json");
  let handle;
  try {
    handle = await open(
      authorityPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    );
    const metadata = await handle.stat();
    const trustedOwner =
      typeof process.getuid !== "function" ||
      metadata.uid === 0 ||
      metadata.uid === process.getuid();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o077) !== 0 ||
      !trustedOwner
    ) {
      throw new Error("private authority file has an unsafe filesystem identity");
    }
    const raw = JSON.parse(await handle.readFile("utf8")) as unknown;
    if (!isRecord(raw)) {
      throw new Error("private authority file is not a JSON object");
    }
    const expectedKeys = [
      "authorityLocation",
      "copiedToAgentMountedVerifierDir",
      "createdAt",
      "helperImage",
      "helperImageDigest",
      "helperImageId",
      "id",
      "isolationPolicyId",
      "isolationProtocol",
      "moduleSha256",
      "privateOutputArchiveSha256",
      "privateOutputTreeSha256",
      "protocol",
      "releaseTaskBindingSha256",
      "releaseTaskId",
      "requiredHarborVersion",
      "rewards",
      "sourceDatasetMutated",
      "targetContainerId",
      "targetContainerRestarted",
      "targetHostPid",
      "targetImageId",
      "taskName",
      "testScript",
      "testTreeSha256",
      "trialName"
    ].sort();
    const rewardRecord = isRecord(raw.rewards) ? raw.rewards : undefined;
    const testScript = nonEmptyString(raw.testScript) ? raw.testScript : undefined;
    const createdAt = nonEmptyString(raw.createdAt)
      ? Date.parse(raw.createdAt)
      : Number.NaN;
    if (
      Object.keys(raw).sort().join("\0") !== expectedKeys.join("\0") ||
      raw.protocol !== isolation.authorityProtocol ||
      raw.isolationProtocol !== isolation.protocol ||
      raw.isolationPolicyId !== isolation.isolationPolicyId ||
      raw.requiredHarborVersion !== isolation.requiredHarborVersion ||
      raw.helperImage !== isolation.helperImage ||
      raw.helperImageDigest !== isolation.helperImageDigest ||
      raw.helperImageId !== isolation.helperImageId ||
      raw.moduleSha256 !== isolation.moduleSha256 ||
      raw.taskName !== `terminal-bench/${input.expectedTaskId}` ||
      raw.trialName !== input.trialName ||
      raw.releaseTaskId !== input.expectedTaskId ||
      raw.releaseTaskBindingSha256 !== input.expectedTaskBindingSha256 ||
      raw.targetContainerId !== input.expectedContainerId ||
      raw.targetImageId !== input.expectedImageId ||
      !Number.isInteger(raw.targetHostPid) ||
      (raw.targetHostPid as number) <= 1 ||
      testScript === undefined ||
      path.posix.isAbsolute(testScript) ||
      testScript.split("/").includes("..") ||
      !terminalBenchOfficialCampaignSha256(raw.testTreeSha256) ||
      !terminalBenchOfficialCampaignSha256(raw.privateOutputArchiveSha256) ||
      !terminalBenchOfficialCampaignSha256(raw.privateOutputTreeSha256) ||
      rewardRecord === undefined ||
      !isDeepStrictEqual(rewardRecord, input.expectedRewards) ||
      !Object.values(rewardRecord).every(
        (value) => typeof value === "number" && Number.isFinite(value)
      ) ||
      raw.authorityLocation !== "host-private-job-sibling" ||
      raw.copiedToAgentMountedVerifierDir !== false ||
      raw.sourceDatasetMutated !== false ||
      raw.targetContainerRestarted !== false ||
      !Number.isFinite(createdAt)
    ) {
      throw new Error("private authority record does not match the official grader run");
    }
    const authorityBody = { ...raw };
    delete authorityBody.id;
    const expectedId = `omega_harbor_authority_${
      createHash("sha256")
        .update(terminalBenchOfficialCampaignCanonicalJson(authorityBody))
        .digest("hex")
        .slice(0, 20)
    }`;
    if (raw.id !== expectedId) {
      throw new Error("private authority record id is invalid");
    }
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(
      `Official Harbor campaign rejected its private verifier authority${detail}: ${authorityPath}`,
      { cause: error }
    );
  } finally {
    await handle?.close();
  }
}

async function assertTerminalBenchOfficialCampaignPrivateVerifierDirectory(
  directoryPath: string
): Promise<void> {
  const metadata = await lstat(directoryPath);
  const trustedOwner =
    typeof process.getuid !== "function" ||
    metadata.uid === 0 ||
    metadata.uid === process.getuid();
  if (
    metadata.isSymbolicLink() ||
    !metadata.isDirectory() ||
    (metadata.mode & 0o077) !== 0 ||
    !trustedOwner
  ) {
    throw new Error(
      `Official Harbor private verifier directory has an unsafe identity: ${directoryPath}`
    );
  }
}

function terminalBenchOfficialCampaignSha256(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function terminalBenchOfficialCampaignCanonicalJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(terminalBenchOfficialCampaignCanonicalJson).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${terminalBenchOfficialCampaignCanonicalJson(value[key])}`
    ).join(",")}}`;
  }
  throw new TypeError("Official Harbor authority must contain canonical JSON values.");
}

function terminalBenchOfficialCampaignHarborResolvedPass(
  trialResult: Record<string, unknown>
): boolean {
  const explicit = (["is_resolved", "isResolved", "resolved"] as const)
    .filter((key) => Object.prototype.hasOwnProperty.call(trialResult, key))
    .map((key) => trialResult[key]);
  // Harbor 0.15 records official resolution through verifier_result.rewards.
  return explicit.length === 0 || explicit.every((value) => value === true);
}

function terminalBenchOfficialCampaignHarborTaskIdentityMatches(
  trialResult: Record<string, unknown>,
  datasetPath: string | undefined,
  expectedTaskId: string
): boolean {
  const identities: string[] = [];
  for (const key of ["task_id", "taskId"] as const) {
    if (!Object.prototype.hasOwnProperty.call(trialResult, key)) {
      continue;
    }
    const value = trialResult[key];
    if (nonEmptyString(value)) {
      identities.push(value);
      continue;
    }
    if (!isRecord(value) || !nonEmptyString(value.path) || !nonEmptyString(datasetPath)) {
      return false;
    }
    const taskPath = path.resolve(value.path);
    const datasetRoot = path.resolve(datasetPath);
    if (path.dirname(taskPath) !== datasetRoot) {
      return false;
    }
    identities.push(path.basename(taskPath));
  }
  for (const key of ["task_name", "taskName"] as const) {
    if (!Object.prototype.hasOwnProperty.call(trialResult, key)) {
      continue;
    }
    const value = trialResult[key];
    if (!nonEmptyString(value)) {
      return false;
    }
    identities.push(value);
  }
  return identities.length > 0 && identities.every(
    (identity) =>
      identity === expectedTaskId ||
      identity === `terminal-bench/${expectedTaskId}`
  );
}

function terminalBenchOfficialCampaignHarborHandoff(
  bridgeResult: Record<string, unknown>,
  bridgeResultPath: string
): unknown | undefined {
  const snakePresent = Object.prototype.hasOwnProperty.call(
    bridgeResult,
    "agent_official_grader_handoff"
  );
  const camelPresent = Object.prototype.hasOwnProperty.call(
    bridgeResult,
    "agentOfficialGraderHandoff"
  );
  if (
    snakePresent &&
    camelPresent &&
    !isDeepStrictEqual(
      bridgeResult.agent_official_grader_handoff,
      bridgeResult.agentOfficialGraderHandoff
    )
  ) {
    throw new Error(
      `Official Harbor campaign found conflicting official-grader handoffs: ${bridgeResultPath}`
    );
  }
  if (snakePresent) {
    return bridgeResult.agent_official_grader_handoff;
  }
  return camelPresent ? bridgeResult.agentOfficialGraderHandoff : undefined;
}

interface TerminalBenchOfficialCampaignHarborTrustedJson {
  readonly value: Record<string, unknown>;
  readonly content: string;
}

async function readOptionalTerminalBenchOfficialCampaignHarborTrustedJson(
  filePath: string,
  label: string
): Promise<TerminalBenchOfficialCampaignHarborTrustedJson | undefined> {
  let handle;
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    );
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw new Error(`Official Harbor campaign could not open trusted ${label}: ${filePath}`, {
      cause: error
    });
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error(
        `Official Harbor campaign trusted ${label} is not a regular file: ${filePath}`
      );
    }
    const content = await handle.readFile("utf8");
    const value = JSON.parse(content) as unknown;
    if (!isRecord(value)) {
      throw new Error(
        `Official Harbor campaign trusted ${label} is not a JSON object: ${filePath}`
      );
    }
    return { value, content };
  } catch (error) {
    throw new Error(`Official Harbor campaign could not read trusted ${label}: ${filePath}`, {
      cause: error
    });
  } finally {
    await handle.close();
  }
}

async function assertTerminalBenchOfficialCampaignHarborTrustedDirectory(
  directoryPath: string,
  label: string
): Promise<void> {
  if (!await terminalBenchOfficialCampaignHarborTrustedDirectoryExists(directoryPath, label)) {
    throw new Error(
      `Official Harbor campaign trusted ${label} directory is missing: ${directoryPath}`
    );
  }
}

async function terminalBenchOfficialCampaignHarborTrustedDirectoryExists(
  directoryPath: string,
  label: string
): Promise<boolean> {
  try {
    const metadata = await lstat(directoryPath);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error(
        `Official Harbor campaign trusted ${label} is not a regular directory: ${directoryPath}`
      );
    }
    return true;
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

async function replaceTerminalBenchOfficialCampaignHarborTrustedJson(
  outputPath: string,
  expectedContent: string,
  replacement: Record<string, unknown>
): Promise<void> {
  const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.official-grader.tmp`;
  let handle;
  try {
    handle = await open(temporaryPath, "wx");
    await handle.writeFile(`${JSON.stringify(replacement, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;

    const current = await readOptionalTerminalBenchOfficialCampaignHarborTrustedJson(
      outputPath,
      "official grader result before finalization"
    );
    if (current === undefined || current.content !== expectedContent) {
      throw new Error(
        `Official Harbor campaign grader result changed before envelope finalization: ${outputPath}`
      );
    }
    await rename(temporaryPath, outputPath);
    const directory = await open(path.dirname(outputPath), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await handle?.close();
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function resumeInvocation(
  manifest: TerminalBenchOfficialRunManifest,
  jobPath: string
): { readonly executable: string; readonly args: readonly string[]; readonly command: readonly string[] } {
  const args: string[] = [];
  if (manifest.launcher === "uvx") {
    args.push(manifest.harborPackage ?? "harbor");
  }
  args.push("job", "resume", "--job-path", jobPath);
  if (manifest.uploadResults === true || manifest.uploadPublic === true || (manifest.shareOrgs?.length ?? 0) > 0 || (manifest.shareUsers?.length ?? 0) > 0) {
    args.push("--upload");
  }
  if (manifest.uploadPublic === true) {
    args.push("--public");
  }
  for (const organization of manifest.shareOrgs ?? []) {
    args.push("--share-org", organization);
  }
  for (const user of manifest.shareUsers ?? []) {
    args.push("--share-user", user);
  }
  return { executable: manifest.executable, args, command: [manifest.executable, ...args] };
}

function mergeRunnerEnvironment(
  manifest: TerminalBenchOfficialRunManifest,
  inherited: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of OMEGA_TERMINAL_BENCH_HARBOR_INHERITED_ENV_KEYS) {
    const value = inherited[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  const runnerEnvironment = environmentAssignments(manifest.runnerEnv ?? [], "manifest.runnerEnv");
  return { ...environment, ...runnerEnvironment };
}

async function terminalBenchOfficialCampaignHarborEnvironment(
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  inherited: NodeJS.ProcessEnv
): Promise<NodeJS.ProcessEnv> {
  const environment = mergeRunnerEnvironment(trial.manifest, inherited);
  if (!requiresAlphaParity(trial.manifest) || trial.manifest.datasetPath === undefined) {
    return environment;
  }
  const releaseTask = await createTerminalBenchReleaseTaskBinding({
    datasetPath: trial.manifest.datasetPath,
    datasetVersion: trial.manifest.datasetVersion ?? "",
    taskId: trial.taskId
  });
  const releaseEnvironment = {
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    [OMEGA_TERMINAL_BENCH_RELEASE_TASK_ID_ENV]: releaseTask.taskId,
    [OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV]: releaseTask.taskBindingSha256
  } as const;
  assertNoTerminalBenchOfficialHarborReleaseEnvironmentConflict(
    inherited,
    releaseEnvironment
  );
  assertNoTerminalBenchOfficialHarborReleaseEnvironmentConflict(
    environment,
    releaseEnvironment
  );
  Object.assign(environment, releaseEnvironment);

  const dockerEnvironment = terminalBenchOfficialHarborDockerEnvironment(environment);
  assertNoTerminalBenchOfficialHarborReleaseEnvironmentConflict(
    inherited,
    dockerEnvironment
  );
  assertNoTerminalBenchOfficialHarborReleaseEnvironmentConflict(
    environment,
    dockerEnvironment
  );
  Object.assign(environment, dockerEnvironment);
  return environment;
}

function assertNoTerminalBenchOfficialHarborReleaseEnvironmentConflict(
  environment: NodeJS.ProcessEnv,
  parentOwned: Readonly<Record<string, string>>
): void {
  for (const [name, value] of Object.entries(parentOwned)) {
    const declared = environment[name];
    if (declared !== undefined && declared !== value) {
      throw new Error(
        `Official Harbor campaign runner environment conflicts with the parent-owned release environment: ${name}`
      );
    }
  }
}

function requiresAlphaParity(manifest: TerminalBenchOfficialRunManifest): boolean {
  return manifest.agentKwargs?.some((entry) => /^omega_agent_parity\s*=\s*1\s*$/.test(entry)) === true;
}

function hasTerminalBenchOfficialCampaignHarborOAuthCredentials(environment: NodeJS.ProcessEnv): boolean {
  return [
    "OMEGA_TB_OAUTH_TOKEN",
    "OMEGA_TB_OAUTH_ACCOUNT_ID",
    "OMEGA_TB_OAUTH_REFRESH"
  ].some((key) => nonEmptyString(environment[key]));
}

async function readEnvironmentFile(filePath: string): Promise<Record<string, string>> {
  const content = await readFile(filePath, "utf8");
  const environment: Record<string, string> = {};
  for (const [lineNumber, rawLine] of content.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const assignment = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const separator = assignment.indexOf("=");
    if (separator < 1) {
      throw new Error(`Invalid environment assignment at ${filePath}:${lineNumber + 1}`);
    }
    const key = assignment.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment key at ${filePath}:${lineNumber + 1}`);
    }
    environment[key] = unquoteEnvironmentValue(assignment.slice(separator + 1).trim());
  }
  return environment;
}

function environmentAssignments(entries: readonly string[], label: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    const key = entry.slice(0, separator).trim();
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment assignment in ${label}: ${entry}`);
    }
    environment[key] = entry.slice(separator + 1);
  }
  return environment;
}

function unquoteEnvironmentValue(value: string): string {
  if (value.length >= 2 && ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  return value;
}

function spawnTerminalBenchOfficialCampaignHarbor(input: {
  readonly executable: string;
  readonly args: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly inheritOutput: boolean;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.executable, [...input.args], {
      env: input.environment,
      stdio: input.inheritOutput ? "inherit" : ["ignore", "pipe", "pipe"]
    });
    if (!input.inheritOutput) {
      child.stdout?.resume();
      child.stderr?.resume();
    }
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}

async function writeTerminalBenchOfficialCampaignEvidence(
  outputPath: string,
  evidence: TerminalBenchOfficialRunEvidence
): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  const temporaryPath = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`
  );
  try {
    await writeFile(temporaryPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    await rename(temporaryPath, outputPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isAlreadyExistsError(error: unknown): boolean {
  return isRecord(error) && error.code === "EEXIST";
}

function isDirectoryError(error: unknown): boolean {
  return isRecord(error) && error.code === "EISDIR";
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await stat(value);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
