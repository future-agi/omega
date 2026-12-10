import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso, type JsonObject } from "@omega/core";
import { parseTerminalBenchDashboard } from "./dashboard.js";
import type {
  TerminalBenchDashboard,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunManifest,
  TerminalBenchSubmissionMaterialization,
  TerminalBenchSubmissionMaterializedArtifact,
  TerminalBenchSubmissionPackage,
  TerminalBenchSubmissionPackageArtifact,
  TerminalBenchSubmissionPackageArtifactKind,
  TerminalBenchSubmissionPackageFinding,
  TerminalBenchSubmissionPackageMaterializeOptions,
  TerminalBenchSubmissionPackageOptions,
  TerminalBenchSubmissionRemoteExecution,
  TerminalBenchSubmissionRemoteExecutionOptions,
  TerminalBenchSubmissionRemotePlan,
  TerminalBenchSubmissionRemotePlanOptions,
  TerminalBenchSubmissionTransportCommand,
  TerminalBenchSubmissionTransportCommandExecutionResult,
  TerminalBenchSubmissionTransportPlan,
  TerminalBenchSubmissionTransportPlanOptions,
  TerminalBenchSubmissionTransportExecution,
  TerminalBenchSubmissionTransportExecutionOptions
} from "./types.js";

const defaultTargetRoot = "submissions/terminal-bench/2.0";
const minimumTrialsPerTask = 5;
const defaultLeaderboardRepositoryId = "harborframework/terminal-bench-2-leaderboard";
const defaultLeaderboardRepositoryUrl = "https://huggingface.co/datasets/harborframework/terminal-bench-2-leaderboard";
const maxTransportReceiptOutputChars = 20_000;

export async function createTerminalBenchSubmissionPackage(
  options: TerminalBenchSubmissionPackageOptions
): Promise<TerminalBenchSubmissionPackage> {
  const manifest = options.manifest ?? options.evidence.manifest;
  const createdAt = nowIso();
  const agentSlug = slug(options.agentSlug ?? options.agentDisplayName);
  const modelSlugs = options.modelSlugs !== undefined && options.modelSlugs.length > 0
    ? options.modelSlugs.map(slug)
    : options.models.map((model) => slug(model.modelName));
  const jobId = slug(options.jobId ?? options.evidence.metadata.runId ?? manifest?.runId ?? options.evidence.id);
  const targetRoot = normalizePosixPath(options.targetRoot ?? defaultTargetRoot);
  const submissionPath = path.posix.join(targetRoot, `${agentSlug}__${modelSlugs.join("+")}`);
  const jobPath = path.posix.join(submissionPath, jobId);
  const metadataYaml = renderSubmissionMetadataYaml(options);
  const configJson = renderSubmissionConfigJson(options.evidence, manifest);
  const dashboardResult = options.dashboard !== undefined
    ? { dashboard: options.dashboard }
    : options.dashboardPath !== undefined
      ? await readSubmissionDashboard(options.dashboardPath)
      : {};

  const artifacts: TerminalBenchSubmissionPackageArtifact[] = [
    generatedArtifact("metadata", path.posix.join(submissionPath, "metadata.yaml"), metadataYaml, "Leaderboard submission metadata."),
    await configArtifact(options.evidence.runDir, path.posix.join(jobPath, "config.json"), configJson),
    ...(await optionalFileArtifact("manifest", options.manifestPath, path.posix.join(jobPath, "omega-manifest.json"), "Omega official-run manifest.")),
    ...(await optionalFileArtifact("evidence", options.evidencePath, path.posix.join(jobPath, "omega-evidence.json"), "Redacted Omega official evidence.")),
    ...(await optionalFileArtifact("gate", options.gatePath, path.posix.join(jobPath, "omega-gate.json"), "Omega release-gate result.")),
    ...(await optionalFileArtifact("dashboard", options.dashboardPath, path.posix.join(jobPath, "omega-dashboard.json"), "Omega benchmark readiness dashboard.")),
    ...(await optionalFileArtifact("scheduled_run_record", options.scheduledRunRecordPath, path.posix.join(jobPath, "omega-scheduled-run.json"), "Omega scheduled-run record.")),
    ...(await trialResultArtifacts(options.evidence, jobPath))
  ];
  const trialCountByTask = countBy(options.evidence.trials.map((trial) => trial.taskId));
  const findings = packageFindings({
    evidence: options.evidence,
    manifest,
    models: options.models,
    artifacts,
    trialCountByTask,
    ...(options.gatePath !== undefined ? { gatePath: options.gatePath } : {}),
    ...(dashboardResult.dashboard !== undefined ? { dashboard: dashboardResult.dashboard } : {}),
    ...(dashboardResult.dashboardError !== undefined ? { dashboardError: dashboardResult.dashboardError } : {}),
    ...(options.dashboardPath !== undefined ? { dashboardPath: options.dashboardPath } : {})
  });
  const status = findings.some((finding) => finding.severity === "critical")
    ? "blocked"
    : findings.some((finding) => finding.severity === "warning")
      ? "review_required"
      : "ready";

  return cleanObject({
    id: `tb_submission_pkg_${hashStrings([
      submissionPath,
      jobPath,
      options.evidence.id,
      JSON.stringify(artifacts.map((artifact) => [artifact.targetPath, artifact.sha256 ?? "missing"]))
    ]).slice(0, 16)}`,
    createdAt,
    status,
    targetRoot,
    submissionPath,
    jobPath,
    agentSlug,
    modelSlugs,
    jobId,
    metadataYaml,
    configJson,
    artifacts,
    findings,
    validationRules: [
      "metadata.yaml must exist under submissions/terminal-bench/2.0/<agent>__<model>/.",
      "Each job directory must contain config.json.",
      "Each trial directory must contain a valid result.json.",
      "Each task must have at least five trials.",
      "Timeout, verifier timeout, CPU, memory, and storage overrides must not be present.",
      "Task instructions and solutions must not be copied into the submission proof package."
    ],
    trialCountByTask,
    official: cleanObject({
      evidenceId: options.evidence.id,
      runId: options.evidence.metadata.runId,
      runKind: options.evidence.integrity.runKind ?? manifest?.integrity.runKind,
      leaderboardCompatible: options.evidence.integrity.leaderboardCompatible ?? manifest?.integrity.leaderboardCompatible,
      dataset: options.evidence.metadata.datasetName !== undefined && options.evidence.metadata.datasetVersion !== undefined
        ? `${options.evidence.metadata.datasetName}==${options.evidence.metadata.datasetVersion}`
        : manifest?.dataset,
      totalTrials: options.evidence.summary.totalTrials,
      resolvedTrials: options.evidence.summary.resolvedTrials,
      accuracy: options.evidence.summary.accuracy,
      bridgeVerification: bridgeVerificationSummary(options.evidence)
    }),
    antiLeak: {
      benchmarkPrivate: true,
      instructionsRedacted: options.evidence.integrity.instructionsRedacted,
      includesTaskInstructions: false,
      notes: [
        "Package artifacts include hashes, generated metadata, and copied result references, not task instructions.",
        "Omega evidence keeps trial instructions redacted to hashes and character counts.",
        "Review trial artifacts before publishing because raw harness outputs can include transcripts or environment details."
      ]
    },
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  }) as unknown as TerminalBenchSubmissionPackage;
}

export function terminalBenchSubmissionPackageToJson(
  submissionPackage: TerminalBenchSubmissionPackage
): JsonObject {
  return JSON.parse(JSON.stringify(submissionPackage)) as JsonObject;
}

export function summarizeTerminalBenchSubmissionPackage(
  submissionPackage: TerminalBenchSubmissionPackage
): JsonObject {
  return cleanObject({
    id: submissionPackage.id,
    status: submissionPackage.status,
    submissionPath: submissionPackage.submissionPath,
    jobPath: submissionPackage.jobPath,
    official: submissionPackage.official,
    artifactCount: submissionPackage.artifacts.length,
    missingRequiredArtifacts: submissionPackage.artifacts.filter((artifact) => artifact.required && !artifact.exists).length,
    findings: submissionPackage.findings.map((finding) => ({
      severity: finding.severity,
      message: finding.message,
      remediation: finding.remediation
    }))
  });
}

export async function materializeTerminalBenchSubmissionPackage(
  submissionPackage: TerminalBenchSubmissionPackage,
  options: TerminalBenchSubmissionPackageMaterializeOptions = {}
): Promise<TerminalBenchSubmissionMaterialization> {
  const createdAt = nowIso();
  const destinationRoot = path.resolve(options.destinationRoot ?? ".");
  const includeOptionalProofArtifacts = options.includeOptionalProofArtifacts ?? true;
  const dryRun = options.dryRun ?? false;
  const overwrite = options.overwrite ?? false;
  const blockingFindings = submissionPackage.findings.filter((finding) => finding.severity === "critical");
  if (blockingFindings.length > 0 && options.allowBlockedPackage !== true) {
    return cleanObject({
      id: `tb_submission_materialization_${hashStrings([submissionPackage.id, destinationRoot, "blocked"]).slice(0, 16)}`,
      packageId: submissionPackage.id,
      createdAt,
      status: "blocked",
      destinationRoot,
      includeOptionalProofArtifacts,
      dryRun,
      overwrite,
      artifacts: [],
      findings: blockingFindings,
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    }) as unknown as TerminalBenchSubmissionMaterialization;
  }

  const artifacts: TerminalBenchSubmissionMaterializedArtifact[] = [];
  for (const artifact of submissionPackage.artifacts.filter((item) => shouldMaterializeArtifact(item, includeOptionalProofArtifacts))) {
    const absolutePath = materializedPath(destinationRoot, artifact.targetPath);
    const content = artifact.generated
      ? generatedArtifactContent(submissionPackage, artifact)
      : undefined;
    if (content !== undefined) {
      if (!dryRun) {
        await writeMaterializedFile(absolutePath, content, overwrite);
      }
      artifacts.push(materializedArtifact(artifact, absolutePath, "write", content));
      continue;
    }
    if (artifact.sourcePath === undefined) {
      throw new Error(`Cannot materialize ${artifact.targetPath}: missing source path.`);
    }
    if (!dryRun) {
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await copyFile(artifact.sourcePath, absolutePath, overwrite ? 0 : constants.COPYFILE_EXCL);
    }
    const file = await readFile(artifact.sourcePath);
    artifacts.push(materializedArtifact(artifact, absolutePath, "copy", file));
  }

  return cleanObject({
    id: `tb_submission_materialization_${hashStrings([
      submissionPackage.id,
      destinationRoot,
      JSON.stringify(artifacts.map((artifact) => [artifact.targetPath, artifact.sha256]))
    ]).slice(0, 16)}`,
    packageId: submissionPackage.id,
    createdAt,
    status: dryRun ? "planned" : "materialized",
    destinationRoot,
    includeOptionalProofArtifacts,
    dryRun,
    overwrite,
    artifacts,
    findings: submissionPackage.findings,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  }) as unknown as TerminalBenchSubmissionMaterialization;
}

export function terminalBenchSubmissionMaterializationToJson(
  materialization: TerminalBenchSubmissionMaterialization
): JsonObject {
  return JSON.parse(JSON.stringify(materialization)) as JsonObject;
}

export function summarizeTerminalBenchSubmissionMaterialization(
  materialization: TerminalBenchSubmissionMaterialization
): JsonObject {
  return cleanObject({
    id: materialization.id,
    packageId: materialization.packageId,
    status: materialization.status,
    destinationRoot: materialization.destinationRoot,
    dryRun: materialization.dryRun,
    overwrite: materialization.overwrite,
    includeOptionalProofArtifacts: materialization.includeOptionalProofArtifacts,
    artifactCount: materialization.artifacts.length,
    findings: materialization.findings.map((finding) => ({
      severity: finding.severity,
      message: finding.message,
      remediation: finding.remediation
    }))
  });
}

export function createTerminalBenchSubmissionTransportPlan(
  options: TerminalBenchSubmissionTransportPlanOptions
): TerminalBenchSubmissionTransportPlan {
  const createdAt = nowIso();
  const repositoryUrl = optionalNonEmptyText(options.repositoryUrl, "repositoryUrl") ?? defaultLeaderboardRepositoryUrl;
  const localRepositoryPath = path.resolve(optionalNonEmptyText(options.localRepositoryPath, "localRepositoryPath") ?? "terminal-bench-2-leaderboard");
  const remoteName = optionalNonEmptyText(options.remoteName, "remoteName") ?? "origin";
  const baseBranch = optionalNonEmptyText(options.baseBranch, "baseBranch") ?? "main";
  const branchName = normalizeBranchName(options.branchName ?? `omega/${options.submissionPackage.agentSlug}-${options.submissionPackage.jobId}`);
  const commitMessage = optionalNonEmptyText(options.commitMessage, "commitMessage") ??
    `Add Terminal-Bench 2.0 submission for ${options.submissionPackage.agentSlug}`;
  const pullRequestTitle = optionalNonEmptyText(options.pullRequestTitle, "pullRequestTitle") ??
    `Add Terminal-Bench 2.0 submission for ${options.submissionPackage.agentSlug}`;
  const materializedSubmissionPath = materializedPath(options.materialization.destinationRoot, options.submissionPackage.submissionPath);
  const repositorySubmissionPath = materializedPath(localRepositoryPath, options.submissionPackage.submissionPath);
  const findings = transportFindings(options);
  const hasCritical = findings.some((finding) => finding.severity === "critical");
  const hasWarning = findings.some((finding) => finding.severity === "warning") || options.submissionPackage.status === "review_required";
  const commands = hasCritical ? [] : transportCommands({
    repositoryUrl,
    localRepositoryPath,
    remoteName,
    baseBranch,
    branchName,
    submissionPath: options.submissionPackage.submissionPath,
    materializedSubmissionPath,
    repositorySubmissionPath,
    commitMessage
  });
  return cleanObject({
    id: `tb_submission_transport_${hashStrings([
      options.submissionPackage.id,
      options.materialization.id,
      repositoryUrl,
      branchName,
      commitMessage
    ]).slice(0, 16)}`,
    createdAt,
    status: hasCritical ? "blocked" : hasWarning ? "review_required" : "ready",
    kind: "git_pr",
    packageId: options.submissionPackage.id,
    materializationId: options.materialization.id,
    repositoryUrl,
    localRepositoryPath,
    remoteName,
    baseBranch,
    branchName,
    submissionPath: options.submissionPackage.submissionPath,
    materializedSubmissionPath,
    repositorySubmissionPath,
    commitMessage,
    pullRequestTitle,
    pullRequestInstructions: [
      "Run the commands after reviewing the materialized package contents.",
      `Open a pull request in the leaderboard repository from ${branchName} into ${baseBranch}.`,
      "Attach package findings, Omega evidence, and gate/dashboard refs in the pull request description when available."
    ],
    commands,
    findings,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  }) as unknown as TerminalBenchSubmissionTransportPlan;
}

export function terminalBenchSubmissionTransportPlanToJson(
  plan: TerminalBenchSubmissionTransportPlan
): JsonObject {
  return JSON.parse(JSON.stringify(plan)) as JsonObject;
}

export function summarizeTerminalBenchSubmissionTransportPlan(
  plan: TerminalBenchSubmissionTransportPlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    status: plan.status,
    kind: plan.kind,
    packageId: plan.packageId,
    materializationId: plan.materializationId,
    repositoryUrl: plan.repositoryUrl,
    branchName: plan.branchName,
    submissionPath: plan.submissionPath,
    commandCount: plan.commands.length,
    findings: plan.findings.map((finding) => ({
      severity: finding.severity,
      message: finding.message,
      remediation: finding.remediation
    }))
  });
}

export async function executeTerminalBenchSubmissionTransportPlan(
  options: TerminalBenchSubmissionTransportExecutionOptions
): Promise<TerminalBenchSubmissionTransportExecution> {
  const createdAt = nowIso();
  const execute = options.execute === true;
  const allowPush = options.allowPush === true;
  const stopOnFailure = options.stopOnFailure ?? true;
  const selectedCommandIds = options.commandIds ?? options.plan.commands.map((command) => command.id);
  const selected = new Set(selectedCommandIds);
  const known = new Set(options.plan.commands.map((command) => command.id));
  const findings = [...options.plan.findings];
  for (const commandId of selectedCommandIds) {
    if (!known.has(commandId)) {
      findings.push(finding(
        "critical",
        `Unknown submission transport command selected: ${commandId}.`,
        "Select one of the commands in the transport plan.",
        commandId
      ));
    }
  }
  if (options.plan.status === "blocked") {
    findings.push(finding(
      "critical",
      "Submission transport plan is blocked.",
      "Resolve transport plan findings before execution.",
      options.plan.id
    ));
  }
  if (options.plan.status === "review_required" && options.allowReviewRequiredPlan !== true) {
    findings.push(finding(
      "critical",
      "Submission transport plan requires review before execution.",
      "Resolve review findings or explicitly allow reviewed execution.",
      options.plan.id
    ));
  }
  if (findings.some((item) => item.severity === "critical")) {
    return cleanObject({
      id: executionId(options.plan.id, createdAt, selectedCommandIds, "blocked"),
      createdAt,
      planId: options.plan.id,
      status: "blocked",
      execute,
      allowPush,
      selectedCommandIds,
      commandResults: [],
      findings,
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    }) as unknown as TerminalBenchSubmissionTransportExecution;
  }
  if (!execute) {
    return cleanObject({
      id: executionId(options.plan.id, createdAt, selectedCommandIds, "planned"),
      createdAt,
      planId: options.plan.id,
      status: "planned",
      execute,
      allowPush,
      selectedCommandIds,
      commandResults: options.plan.commands.map((command) => skippedCommandResult(command, selected.has(command.id) ? "dry_run" : "not_selected")),
      findings,
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    }) as unknown as TerminalBenchSubmissionTransportExecution;
  }
  if (options.executor === undefined) {
    throw new Error("executeTerminalBenchSubmissionTransportPlan requires an executor when execute is true.");
  }

  const commandResults: TerminalBenchSubmissionTransportCommandExecutionResult[] = [];
  let failed = false;
  for (const command of options.plan.commands) {
    if (!selected.has(command.id)) {
      commandResults.push(skippedCommandResult(command, "not_selected"));
      continue;
    }
    if (failed && stopOnFailure) {
      commandResults.push(skippedCommandResult(command, "prior_failure"));
      continue;
    }
    if (isTransportPushCommand(command) && !allowPush) {
      commandResults.push(skippedCommandResult(command, "push_not_allowed"));
      continue;
    }
    const startedAt = nowIso();
    try {
      const result = await options.executor(command);
      const endedAt = nowIso();
      commandResults.push(cleanObject({
        id: command.id,
        description: command.description,
        command: command.command,
        skipped: false,
        startedAt,
        endedAt,
        exitCode: result.exitCode,
        ...(result.stdout !== undefined ? { stdout: sanitizeTransportCommandOutput(result.stdout) } : {}),
        ...(result.stderr !== undefined ? { stderr: sanitizeTransportCommandOutput(result.stderr) } : {})
      }) as unknown as TerminalBenchSubmissionTransportCommandExecutionResult);
      if (result.exitCode !== 0) {
        failed = true;
      }
    } catch (error) {
      const endedAt = nowIso();
      commandResults.push(cleanObject({
        id: command.id,
        description: command.description,
        command: command.command,
        skipped: false,
        startedAt,
        endedAt,
        exitCode: 1,
        error: sanitizeTransportCommandOutput(error instanceof Error ? error.message : String(error))
      }) as unknown as TerminalBenchSubmissionTransportCommandExecutionResult);
      failed = true;
    }
  }
  const skippedSelected = commandResults.some((result) => result.skipped && result.skipReason !== "not_selected");
  const subset = commandResults.some((result) => result.skipped && result.skipReason === "not_selected");
  return cleanObject({
    id: executionId(options.plan.id, createdAt, selectedCommandIds, failed ? "failed" : skippedSelected || subset ? "partial" : "completed"),
    createdAt,
    planId: options.plan.id,
    status: failed ? "failed" : skippedSelected || subset ? "partial" : "completed",
    execute,
    allowPush,
    selectedCommandIds,
    commandResults,
    findings,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  }) as unknown as TerminalBenchSubmissionTransportExecution;
}

export function terminalBenchSubmissionTransportExecutionToJson(
  execution: TerminalBenchSubmissionTransportExecution
): JsonObject {
  return JSON.parse(JSON.stringify(execution)) as JsonObject;
}

export function summarizeTerminalBenchSubmissionTransportExecution(
  execution: TerminalBenchSubmissionTransportExecution
): JsonObject {
  return cleanObject({
    id: execution.id,
    planId: execution.planId,
    status: execution.status,
    execute: execution.execute,
    allowPush: execution.allowPush,
    commandCount: execution.commandResults.length,
    executedCommands: execution.commandResults.filter((result) => !result.skipped).length,
    skippedCommands: execution.commandResults.filter((result) => result.skipped).length,
    failedCommands: execution.commandResults.filter((result) => result.exitCode !== undefined && result.exitCode !== 0).length,
    findings: execution.findings.map((finding) => ({
      severity: finding.severity,
      message: finding.message,
      remediation: finding.remediation
    }))
  });
}

export function createTerminalBenchSubmissionRemotePlan(
  options: TerminalBenchSubmissionRemotePlanOptions
): TerminalBenchSubmissionRemotePlan {
  const createdAt = nowIso();
  const repositoryId = optionalNonEmptyText(options.repositoryId, "repositoryId") ?? defaultLeaderboardRepositoryId;
  const repoType = options.repoType ?? "dataset";
  const localPath = path.resolve(options.localPath ?? materializedPath(options.materialization.destinationRoot, options.submissionPackage.submissionPath));
  const pathInRepo = normalizeRemotePathInRepo(options.pathInRepo ?? options.submissionPackage.submissionPath);
  const tokenEnvVar = optionalNonEmptyText(options.tokenEnvVar, "tokenEnvVar") ?? "HF_TOKEN";
  const allowedRepositoryIds = options.allowedRepositoryIds !== undefined && options.allowedRepositoryIds.length > 0
    ? [...options.allowedRepositoryIds]
    : [defaultLeaderboardRepositoryId];
  const commitMessage = optionalNonEmptyText(options.commitMessage, "commitMessage") ??
    `Add Terminal-Bench 2.0 submission for ${options.submissionPackage.agentSlug}`;
  const commitDescription = optionalNonEmptyText(options.commitDescription, "commitDescription") ??
    [
      `Package: ${options.submissionPackage.id}`,
      `Materialization: ${options.materialization.id}`,
      `Evidence: ${options.submissionPackage.official.evidenceId}`,
      `Accuracy: ${(options.submissionPackage.official.accuracy * 100).toFixed(2)}%`,
      "Generated by Omega submission packaging."
    ].join("\n");
  const findings = remoteSubmissionFindings(options);
  const hasCritical = findings.some((finding) => finding.severity === "critical");
  const hasWarning = findings.some((finding) => finding.severity === "warning") || options.submissionPackage.status === "review_required";
  const commands = hasCritical ? [] : remoteSubmissionCommands({
    repositoryId,
    repoType,
    localPath,
    pathInRepo,
    commitMessage,
    commitDescription
  });
  return cleanObject({
    id: `tb_submission_remote_${hashStrings([
      options.submissionPackage.id,
      options.materialization.id,
      repositoryId,
      pathInRepo,
      commitMessage
    ]).slice(0, 16)}`,
    createdAt,
    status: hasCritical ? "blocked" : hasWarning ? "review_required" : "ready",
    kind: "hub_cli_pr",
    packageId: options.submissionPackage.id,
    materializationId: options.materialization.id,
    repositoryId,
    repoType,
    localPath,
    pathInRepo,
    tokenEnvVar,
    allowedRepositoryIds,
    commitMessage,
    commitDescription,
    pullRequestInstructions: [
      `Authenticate the public Hub CLI with ${tokenEnvVar} or a reviewed local login before execution.`,
      "Run the remote command only after reviewing the local materialized package and transport receipt.",
      "Attach Omega package, gate, dashboard, and execution receipt refs to the resulting pull request."
    ],
    commands,
    findings,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  }) as unknown as TerminalBenchSubmissionRemotePlan;
}

export function terminalBenchSubmissionRemotePlanToJson(
  plan: TerminalBenchSubmissionRemotePlan
): JsonObject {
  return JSON.parse(JSON.stringify(plan)) as JsonObject;
}

export function summarizeTerminalBenchSubmissionRemotePlan(
  plan: TerminalBenchSubmissionRemotePlan
): JsonObject {
  return cleanObject({
    id: plan.id,
    status: plan.status,
    kind: plan.kind,
    packageId: plan.packageId,
    materializationId: plan.materializationId,
    repositoryId: plan.repositoryId,
    repoType: plan.repoType,
    pathInRepo: plan.pathInRepo,
    commandCount: plan.commands.length,
    findings: plan.findings.map((finding) => ({
      severity: finding.severity,
      message: finding.message,
      remediation: finding.remediation
    }))
  });
}

export async function executeTerminalBenchSubmissionRemotePlan(
  options: TerminalBenchSubmissionRemoteExecutionOptions
): Promise<TerminalBenchSubmissionRemoteExecution> {
  const createdAt = nowIso();
  const execute = options.execute === true;
  const allowRemote = options.allowRemote === true;
  const stopOnFailure = options.stopOnFailure ?? true;
  const selectedCommandIds = options.commandIds ?? options.plan.commands.map((command) => command.id);
  const selected = new Set(selectedCommandIds);
  const known = new Set(options.plan.commands.map((command) => command.id));
  const findings = [...options.plan.findings];
  for (const commandId of selectedCommandIds) {
    if (!known.has(commandId)) {
      findings.push(finding(
        "critical",
        `Unknown remote submission command selected: ${commandId}.`,
        "Select one of the commands in the remote submission plan.",
        commandId
      ));
    }
  }
  if (options.plan.status === "blocked") {
    findings.push(finding(
      "critical",
      "Remote submission plan is blocked.",
      "Resolve remote submission findings before execution.",
      options.plan.id
    ));
  }
  if (options.plan.status === "review_required" && options.allowReviewRequiredPlan !== true) {
    findings.push(finding(
      "critical",
      "Remote submission plan requires review before execution.",
      "Resolve review findings or explicitly allow reviewed execution.",
      options.plan.id
    ));
  }
  if (findings.some((item) => item.severity === "critical")) {
    return cleanObject({
      id: remoteExecutionId(options.plan.id, createdAt, selectedCommandIds, "blocked"),
      createdAt,
      planId: options.plan.id,
      status: "blocked",
      execute,
      allowRemote,
      selectedCommandIds,
      commandResults: [],
      findings,
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    }) as unknown as TerminalBenchSubmissionRemoteExecution;
  }
  if (!execute) {
    return cleanObject({
      id: remoteExecutionId(options.plan.id, createdAt, selectedCommandIds, "planned"),
      createdAt,
      planId: options.plan.id,
      status: "planned",
      execute,
      allowRemote,
      selectedCommandIds,
      commandResults: options.plan.commands.map((command) => skippedCommandResult(command, selected.has(command.id) ? "dry_run" : "not_selected")),
      findings,
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    }) as unknown as TerminalBenchSubmissionRemoteExecution;
  }
  if (options.executor === undefined) {
    throw new Error("executeTerminalBenchSubmissionRemotePlan requires an executor when execute is true.");
  }

  const commandResults: TerminalBenchSubmissionTransportCommandExecutionResult[] = [];
  let failed = false;
  for (const command of options.plan.commands) {
    if (!selected.has(command.id)) {
      commandResults.push(skippedCommandResult(command, "not_selected"));
      continue;
    }
    if (failed && stopOnFailure) {
      commandResults.push(skippedCommandResult(command, "prior_failure"));
      continue;
    }
    if (isRemoteSubmissionCommand(command) && !allowRemote) {
      commandResults.push(skippedCommandResult(command, "remote_not_allowed"));
      continue;
    }
    const startedAt = nowIso();
    try {
      const result = await options.executor(command);
      const endedAt = nowIso();
      commandResults.push(cleanObject({
        id: command.id,
        description: command.description,
        command: command.command,
        skipped: false,
        startedAt,
        endedAt,
        exitCode: result.exitCode,
        ...(result.stdout !== undefined ? { stdout: sanitizeTransportCommandOutput(result.stdout) } : {}),
        ...(result.stderr !== undefined ? { stderr: sanitizeTransportCommandOutput(result.stderr) } : {})
      }) as unknown as TerminalBenchSubmissionTransportCommandExecutionResult);
      if (result.exitCode !== 0) {
        failed = true;
      }
    } catch (error) {
      const endedAt = nowIso();
      commandResults.push(cleanObject({
        id: command.id,
        description: command.description,
        command: command.command,
        skipped: false,
        startedAt,
        endedAt,
        exitCode: 1,
        error: sanitizeTransportCommandOutput(error instanceof Error ? error.message : String(error))
      }) as unknown as TerminalBenchSubmissionTransportCommandExecutionResult);
      failed = true;
    }
  }
  const skippedSelected = commandResults.some((result) => result.skipped && result.skipReason !== "not_selected");
  const subset = commandResults.some((result) => result.skipped && result.skipReason === "not_selected");
  return cleanObject({
    id: remoteExecutionId(options.plan.id, createdAt, selectedCommandIds, failed ? "failed" : skippedSelected || subset ? "partial" : "completed"),
    createdAt,
    planId: options.plan.id,
    status: failed ? "failed" : skippedSelected || subset ? "partial" : "completed",
    execute,
    allowRemote,
    selectedCommandIds,
    commandResults,
    findings,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  }) as unknown as TerminalBenchSubmissionRemoteExecution;
}

export function terminalBenchSubmissionRemoteExecutionToJson(
  execution: TerminalBenchSubmissionRemoteExecution
): JsonObject {
  return JSON.parse(JSON.stringify(execution)) as JsonObject;
}

export function summarizeTerminalBenchSubmissionRemoteExecution(
  execution: TerminalBenchSubmissionRemoteExecution
): JsonObject {
  return cleanObject({
    id: execution.id,
    planId: execution.planId,
    status: execution.status,
    execute: execution.execute,
    allowRemote: execution.allowRemote,
    commandCount: execution.commandResults.length,
    executedCommands: execution.commandResults.filter((result) => !result.skipped).length,
    skippedCommands: execution.commandResults.filter((result) => result.skipped).length,
    failedCommands: execution.commandResults.filter((result) => result.exitCode !== undefined && result.exitCode !== 0).length,
    findings: execution.findings.map((finding) => ({
      severity: finding.severity,
      message: finding.message,
      remediation: finding.remediation
    }))
  });
}

function renderSubmissionMetadataYaml(options: TerminalBenchSubmissionPackageOptions): string {
  return [
    `agent_url: ${yamlString(options.agentUrl)}`,
    `agent_display_name: ${yamlString(options.agentDisplayName)}`,
    `agent_org_display_name: ${yamlString(options.agentOrgDisplayName)}`,
    "models:",
    ...options.models.flatMap((model) => [
      `  - model_name: ${yamlString(model.modelName)}`,
      `    model_provider: ${yamlString(model.modelProvider)}`,
      `    model_display_name: ${yamlString(model.modelDisplayName)}`,
      `    model_org_display_name: ${yamlString(model.modelOrgDisplayName)}`
    ])
  ].join("\n") + "\n";
}

function renderSubmissionConfigJson(
  evidence: TerminalBenchOfficialRunEvidence,
  manifest: TerminalBenchOfficialRunManifest | undefined
): string {
  return `${JSON.stringify(cleanObject({
    run_id: evidence.metadata.runId,
    dataset: manifest?.dataset,
    dataset_name: evidence.metadata.datasetName ?? manifest?.datasetName,
    dataset_version: evidence.metadata.datasetVersion ?? manifest?.datasetVersion,
    agent: manifest?.agent ?? evidence.metadata.agentName,
    agent_import_path: manifest?.agentImportPath,
    model: manifest?.model ?? evidence.metadata.modelName,
    n_attempts: manifest?.nAttempts ?? evidence.metadata.nAttempts,
    n_concurrent: manifest?.nConcurrent ?? evidence.metadata.nConcurrentTrials,
    timeout_multiplier: 1.0,
    omega_evidence_id: evidence.id,
    omega_instructions_redacted: evidence.integrity.instructionsRedacted,
    omega_benchmark_private: evidence.integrity.benchmarkPrivate
  }), null, 2)}\n`;
}

function packageFindings(input: {
  readonly evidence: TerminalBenchOfficialRunEvidence;
  readonly manifest: TerminalBenchOfficialRunManifest | undefined;
  readonly models: TerminalBenchSubmissionPackageOptions["models"];
  readonly artifacts: readonly TerminalBenchSubmissionPackageArtifact[];
  readonly trialCountByTask: Readonly<Record<string, number>>;
  readonly gatePath?: string;
  readonly dashboard?: TerminalBenchDashboard;
  readonly dashboardError?: string;
  readonly dashboardPath?: string;
}): TerminalBenchSubmissionPackageFinding[] {
  const findings: TerminalBenchSubmissionPackageFinding[] = [];
  if (!input.evidence.integrity.instructionsRedacted) {
    findings.push(finding("critical", "Official evidence does not prove instruction redaction.", "Re-import evidence through Omega's redacted official importer.", input.evidence.id));
  }
  if (input.manifest === undefined) {
    findings.push(finding("critical", "No official-run manifest is attached.", "Attach the reviewed manifest used for the benchmark run.", input.evidence.id));
  } else if (!input.manifest.integrity.leaderboardCompatible) {
    findings.push(finding("critical", "The official-run manifest is not leaderboard-compatible.", "Run the full pinned benchmark without task filters, local datasets, custom registries, or extra args.", input.manifest.id));
  }
  if (input.models.length === 0) {
    findings.push(finding("critical", "Submission metadata has no models.", "Provide at least one model metadata entry for metadata.yaml."));
  }
  const missingRequired = input.artifacts.filter((artifact) => artifact.required && !artifact.exists);
  for (const artifact of missingRequired) {
    findings.push(finding("critical", `Missing required artifact: ${artifact.targetPath}.`, "Generate or copy the required file from the official run output before packaging.", artifact.sourcePath ?? artifact.targetPath));
  }
  for (const [taskId, count] of Object.entries(input.trialCountByTask)) {
    if (count < minimumTrialsPerTask) {
      findings.push(finding("critical", `Task ${taskId} has ${count} trial(s), below the required ${minimumTrialsPerTask}.`, "Run the benchmark with at least five attempts per task before creating a leaderboard package.", taskId));
    }
  }
  const attemptStrategyDiversity = submissionAttemptStrategyDiversity(input.evidence);
  if (attemptStrategyDiversity.passAt5Tasks > 0 && (attemptStrategyDiversity.collapsedPassAt5Tasks > 0 || attemptStrategyDiversity.missingTrials > 0)) {
    findings.push(finding(
      "critical",
      `Official evidence pass@5 attempt-strategy diversity is incomplete: diverse_tasks=${attemptStrategyDiversity.diversePassAt5Tasks} collapsed_tasks=${attemptStrategyDiversity.collapsedPassAt5Tasks} missing_trials=${attemptStrategyDiversity.missingTrials}.`,
      "Regenerate the run through the Omega pass@5 strategy portfolio so every task has five imported trials with distinct attempt strategies.",
      input.evidence.id
    ));
  }
  if (input.evidence.trials.length === 0) {
    findings.push(finding("critical", "Official evidence contains no trials.", "Import a completed official benchmark run before packaging.", input.evidence.id));
  }
  const bridgeVerification = bridgeVerificationSummary(input.evidence);
  if (bridgeVerification.failed + bridgeVerification.missing > 0) {
    findings.push(finding(
      "critical",
      `Official evidence bridge verification is incomplete: passed=${bridgeVerification.passed} failed=${bridgeVerification.failed} missing=${bridgeVerification.missing}.`,
      "Run the official benchmark through the Omega bridge proof contract and re-import evidence before packaging.",
      input.evidence.id
    ));
  }
  if (bridgeVerification.generatedArtifactStubTrials > 0) {
    findings.push(finding(
      "critical",
      `Official evidence bridge verification has generated-artifact stub signals: ${bridgeVerification.generatedArtifactStubTrials} trial${bridgeVerification.generatedArtifactStubTrials === 1 ? "" : "s"}, ${bridgeVerification.generatedArtifactStubs} signal${bridgeVerification.generatedArtifactStubs === 1 ? "" : "s"}.`,
      "Dispatch artifact-verification repair, replace fake or simplified generated artifacts with real asset-grounded implementations, then rerun official bridge proof.",
      input.evidence.id
    ));
  }
  if (bridgeVerification.futureIntentFinalAnswers > 0) {
    findings.push(finding(
      "critical",
      `Official evidence bridge verification has future-intent final answers: ${bridgeVerification.futureIntentFinalAnswers} trial${bridgeVerification.futureIntentFinalAnswers === 1 ? "" : "s"}.`,
      "Resume unfinished trajectories, execute the next repair or verifier step, then rerun official bridge proof before packaging.",
      input.evidence.id
    ));
  }
  if (
    bridgeVerification.retryPolicyExhausted +
    bridgeVerification.retryPolicyIntegrityBlocked +
    bridgeVerification.retryPolicyZeroBudgetBlocked >
    0
  ) {
    findings.push(finding(
      "critical",
      `Official evidence bridge retry policy failed closed: exhausted=${bridgeVerification.retryPolicyExhausted} integrity_blocked=${bridgeVerification.retryPolicyIntegrityBlocked} zero_budget=${bridgeVerification.retryPolicyZeroBudgetBlocked}.`,
      "Dispatch bridge-retry repair, re-import clean official evidence, and regenerate the package only after retry-policy blockers are zero.",
      input.evidence.id
    ));
  }
  if (input.manifest !== undefined && hasDisallowedOverride(input.manifest.command)) {
    findings.push(finding("critical", "Official manifest contains timeout or resource override flags.", "Remove timeout, verifier, CPU, memory, and storage overrides and rerun the benchmark.", input.manifest.id));
  }
  if (input.gatePath === undefined) {
    findings.push(finding("warning", "No Omega gate artifact is attached.", "Attach the preset gate EvalSuiteResult so release promotion and submission review share the same evidence.", input.evidence.id));
  }
  if (input.dashboardPath === undefined) {
    findings.push(finding("warning", "No Omega dashboard artifact is attached.", "Attach the benchmark dashboard so freshness, gates, schedules, and repairs are reviewable.", input.evidence.id));
  } else if (input.dashboardError !== undefined) {
    findings.push(finding(
      "critical",
      `Attached Omega dashboard artifact is invalid: ${input.dashboardError}`,
      "Regenerate the benchmark dashboard and attach a parseable Omega dashboard artifact.",
      input.dashboardPath
    ));
  } else if (input.dashboard !== undefined && input.dashboard.status !== "ready") {
    findings.push(finding(
      "critical",
      `Omega dashboard is not ready: ${input.dashboard.status}.`,
      "Resolve dashboard reasons before creating a leaderboard submission package.",
      input.dashboard.id
    ));
  }
  return findings;
}

function submissionAttemptStrategyDiversity(evidence: TerminalBenchOfficialRunEvidence): {
  readonly passAt5Tasks: number;
  readonly diversePassAt5Tasks: number;
  readonly collapsedPassAt5Tasks: number;
  readonly missingTrials: number;
} {
  const groups = new Map<string, typeof evidence.trials>();
  for (const trial of evidence.trials) {
    groups.set(trial.taskId, [...(groups.get(trial.taskId) ?? []), trial]);
  }
  let passAt5Tasks = 0;
  let diversePassAt5Tasks = 0;
  let collapsedPassAt5Tasks = 0;
  for (const trials of groups.values()) {
    if (trials.length < minimumTrialsPerTask) {
      continue;
    }
    passAt5Tasks += 1;
    const strategies = trials.map((trial) => trial.attemptStrategy).filter((strategy): strategy is string => strategy !== undefined);
    if (strategies.length === trials.length && new Set(strategies).size >= minimumTrialsPerTask) {
      diversePassAt5Tasks += 1;
    } else {
      collapsedPassAt5Tasks += 1;
    }
  }
  return {
    passAt5Tasks: Math.max(passAt5Tasks, evidence.summary.attemptStrategyPassAt5Tasks ?? 0),
    diversePassAt5Tasks: Math.max(diversePassAt5Tasks, evidence.summary.attemptStrategyDiversePassAt5Tasks ?? 0),
    collapsedPassAt5Tasks: Math.max(collapsedPassAt5Tasks, evidence.summary.attemptStrategyCollapsedPassAt5Tasks ?? 0),
    missingTrials: Math.max(evidence.trials.filter((trial) => trial.attemptStrategy === undefined).length, evidence.summary.attemptStrategyMissingTrials ?? 0)
  };
}

async function readSubmissionDashboard(dashboardPath: string): Promise<{
  readonly dashboard?: TerminalBenchDashboard;
  readonly dashboardError?: string;
}> {
  try {
    return {
      dashboard: parseTerminalBenchDashboard(
        JSON.parse(await readFile(dashboardPath, "utf8")) as unknown,
        dashboardPath
      )
    };
  } catch (error) {
    return {
      dashboardError: error instanceof Error ? error.message : String(error)
    };
  }
}

async function configArtifact(
  runDir: string,
  targetPath: string,
  generatedConfig: string
): Promise<TerminalBenchSubmissionPackageArtifact> {
  const sourcePath = path.join(runDir, "config.json");
  const file = await fileArtifact("config", sourcePath, targetPath, "Official run config.", true);
  return file.exists ? file : generatedArtifact("config", targetPath, generatedConfig, "Generated config review summary.");
}

async function trialResultArtifacts(
  evidence: TerminalBenchOfficialRunEvidence,
  jobPath: string
): Promise<TerminalBenchSubmissionPackageArtifact[]> {
  const artifacts: TerminalBenchSubmissionPackageArtifact[] = [];
  for (const trial of evidence.trials) {
    const trialFolder = `${slug(trial.taskId)}__${slug(trial.trialName)}`;
    const sourcePath = await firstExistingPath([
      path.join(evidence.runDir, trial.taskId, trial.trialName, "result.json"),
      path.join(evidence.runDir, trial.taskId, trial.trialName, "results.json"),
      path.join(evidence.runDir, trial.trialName, "result.json"),
      path.join(evidence.runDir, trial.trialName, "results.json")
    ]);
    artifacts.push(await fileArtifact(
      "trial_result",
      sourcePath ?? path.join(evidence.runDir, trial.taskId, trial.trialName, "result.json"),
      path.posix.join(jobPath, trialFolder, "result.json"),
      `Official trial result for ${trial.taskId}/${trial.trialName}.`,
      true
    ));
  }
  return artifacts;
}

async function optionalFileArtifact(
  kind: TerminalBenchSubmissionPackageArtifactKind,
  sourcePath: string | undefined,
  targetPath: string,
  description: string
): Promise<TerminalBenchSubmissionPackageArtifact[]> {
  return sourcePath === undefined ? [] : [await fileArtifact(kind, sourcePath, targetPath, description, false)];
}

function generatedArtifact(
  kind: TerminalBenchSubmissionPackageArtifactKind,
  targetPath: string,
  content: string,
  description: string
): TerminalBenchSubmissionPackageArtifact {
  return {
    kind,
    targetPath,
    bytes: Buffer.byteLength(content),
    sha256: sha256(Buffer.from(content)),
    exists: true,
    required: kind === "metadata" || kind === "config",
    benchmarkPrivate: kind !== "metadata",
    generated: true,
    description
  };
}

function shouldMaterializeArtifact(
  artifact: TerminalBenchSubmissionPackageArtifact,
  includeOptionalProofArtifacts: boolean
): boolean {
  return includeOptionalProofArtifacts || artifact.kind === "metadata" || artifact.kind === "config" || artifact.kind === "trial_result";
}

function generatedArtifactContent(
  submissionPackage: TerminalBenchSubmissionPackage,
  artifact: TerminalBenchSubmissionPackageArtifact
): Buffer | undefined {
  if (artifact.kind === "metadata") {
    return Buffer.from(submissionPackage.metadataYaml);
  }
  if (artifact.kind === "config" && artifact.generated) {
    return Buffer.from(submissionPackage.configJson);
  }
  return undefined;
}

async function writeMaterializedFile(filePath: string, content: Buffer, overwrite: boolean): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, { flag: overwrite ? "w" : "wx" });
}

function materializedArtifact(
  artifact: TerminalBenchSubmissionPackageArtifact,
  absolutePath: string,
  action: "write" | "copy",
  content: Buffer
): TerminalBenchSubmissionMaterializedArtifact {
  return cleanObject({
    kind: artifact.kind,
    action,
    targetPath: artifact.targetPath,
    absolutePath,
    ...(artifact.sourcePath !== undefined ? { sourcePath: artifact.sourcePath } : {}),
    bytes: content.byteLength,
    sha256: sha256(content),
    generated: artifact.generated,
    benchmarkPrivate: artifact.benchmarkPrivate
  }) as unknown as TerminalBenchSubmissionMaterializedArtifact;
}

function materializedPath(destinationRoot: string, targetPath: string): string {
  const normalized = targetPath.replace(/\\/g, "/");
  if (path.posix.isAbsolute(normalized)) {
    throw new Error(`Submission package target path must be relative: ${targetPath}`);
  }
  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === "..")) {
    throw new Error(`Submission package target path cannot escape the destination root: ${targetPath}`);
  }
  const absolutePath = path.resolve(destinationRoot, ...segments);
  const relative = path.relative(destinationRoot, absolutePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Submission package target path cannot escape the destination root: ${targetPath}`);
  }
  return absolutePath;
}

function transportFindings(options: TerminalBenchSubmissionTransportPlanOptions): TerminalBenchSubmissionPackageFinding[] {
  const findings: TerminalBenchSubmissionPackageFinding[] = [];
  const retryBlockers = submissionPackageRetryPolicyBlockers(options.submissionPackage);
  if (options.submissionPackage.status === "blocked") {
    findings.push(finding(
      "critical",
      "Submission package is blocked.",
      "Resolve critical package findings before preparing leaderboard transport.",
      options.submissionPackage.id
    ));
  }
  if (retryBlockers.total > 0) {
    findings.push(finding(
      "critical",
      `Submission package bridge retry policy failed closed: exhausted=${retryBlockers.exhausted} integrity_blocked=${retryBlockers.integrityBlocked} zero_budget=${retryBlockers.zeroBudgetBlocked}.`,
      "Regenerate the submission package from clean official evidence before preparing leaderboard transport.",
      options.submissionPackage.id
    ));
  }
  if (options.submissionPackage.status === "review_required" && options.allowReviewRequiredPackage !== true) {
    findings.push(finding(
      "warning",
      "Submission package still requires review.",
      "Review package warnings or pass allowReviewRequiredPackage after documenting the decision.",
      options.submissionPackage.id
    ));
  }
  if (options.materialization.packageId !== options.submissionPackage.id) {
    findings.push(finding(
      "critical",
      "Materialization does not match the submission package.",
      "Regenerate materialization from the same package before preparing transport.",
      options.materialization.id
    ));
  }
  if (options.materialization.status !== "materialized") {
    findings.push(finding(
      "critical",
      "Submission package has not been materialized.",
      "Run materialization without --dry-run and without blocked-package refusal before preparing transport.",
      options.materialization.id
    ));
  }
  const materializedTargets = new Set(options.materialization.artifacts.map((artifact) => artifact.targetPath));
  const requiredTargets = options.submissionPackage.artifacts
    .filter((artifact) => artifact.kind === "metadata" || artifact.kind === "config" || artifact.kind === "trial_result")
    .map((artifact) => artifact.targetPath);
  for (const targetPath of requiredTargets) {
    if (!materializedTargets.has(targetPath)) {
      findings.push(finding(
        "critical",
        `Required public submission artifact was not materialized: ${targetPath}.`,
        "Materialize metadata, config, and trial result artifacts before preparing transport.",
        targetPath
      ));
    }
  }
  const criticalMaterializationFindings = options.materialization.findings.filter((finding) => finding.severity === "critical");
  for (const item of criticalMaterializationFindings) {
    findings.push(item);
  }
  return findings;
}

function submissionPackageRetryPolicyBlockers(submissionPackage: TerminalBenchSubmissionPackage): {
  readonly exhausted: number;
  readonly integrityBlocked: number;
  readonly zeroBudgetBlocked: number;
  readonly total: number;
} {
  const bridgeVerification = submissionPackage.official.bridgeVerification;
  const exhausted = nonNegativeCount(bridgeVerification.retryPolicyExhausted);
  const integrityBlocked = nonNegativeCount(bridgeVerification.retryPolicyIntegrityBlocked);
  const zeroBudgetBlocked = nonNegativeCount(bridgeVerification.retryPolicyZeroBudgetBlocked);
  return {
    exhausted,
    integrityBlocked,
    zeroBudgetBlocked,
    total: exhausted + integrityBlocked + zeroBudgetBlocked
  };
}

function nonNegativeCount(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0;
}

function transportCommands(input: {
  readonly repositoryUrl: string;
  readonly localRepositoryPath: string;
  readonly remoteName: string;
  readonly baseBranch: string;
  readonly branchName: string;
  readonly submissionPath: string;
  readonly materializedSubmissionPath: string;
  readonly repositorySubmissionPath: string;
  readonly commitMessage: string;
}): TerminalBenchSubmissionTransportCommand[] {
  return [
    transportCommand(
      "clone",
      "Clone the leaderboard repository if it is not already present.",
      ["git", "clone", input.repositoryUrl, input.localRepositoryPath]
    ),
    transportCommand(
      "fetch",
      "Fetch the latest leaderboard base branch.",
      ["git", "-C", input.localRepositoryPath, "fetch", input.remoteName, input.baseBranch]
    ),
    transportCommand(
      "checkout",
      "Create or reset a review branch from the leaderboard base branch.",
      ["git", "-C", input.localRepositoryPath, "checkout", "-B", input.branchName, `${input.remoteName}/${input.baseBranch}`]
    ),
    transportCommand(
      "mkdir",
      "Ensure the target submission directory exists.",
      ["mkdir", "-p", input.repositorySubmissionPath]
    ),
    transportCommand(
      "sync",
      "Copy the materialized submission into the leaderboard repository tree.",
      ["rsync", "-a", "--delete", ensureTrailingSlash(input.materializedSubmissionPath), ensureTrailingSlash(input.repositorySubmissionPath)]
    ),
    transportCommand(
      "add",
      "Stage the leaderboard submission path.",
      ["git", "-C", input.localRepositoryPath, "add", input.submissionPath]
    ),
    transportCommand(
      "status",
      "Review the staged submission diff summary before committing.",
      ["git", "-C", input.localRepositoryPath, "status", "--short", input.submissionPath]
    ),
    transportCommand(
      "commit",
      "Commit the reviewed submission package.",
      ["git", "-C", input.localRepositoryPath, "commit", "-m", input.commitMessage]
    ),
    transportCommand(
      "push",
      "Push the submission branch for pull request review.",
      ["git", "-C", input.localRepositoryPath, "push", "-u", input.remoteName, input.branchName]
    )
  ];
}

function remoteSubmissionFindings(options: TerminalBenchSubmissionRemotePlanOptions): TerminalBenchSubmissionPackageFinding[] {
  const findings = transportFindings({
    submissionPackage: options.submissionPackage,
    materialization: options.materialization,
    ...(options.allowReviewRequiredPackage !== undefined ? { allowReviewRequiredPackage: options.allowReviewRequiredPackage } : {})
  });
  const repositoryId = options.repositoryId ?? defaultLeaderboardRepositoryId;
  const allowedRepositoryIds = options.allowedRepositoryIds !== undefined && options.allowedRepositoryIds.length > 0
    ? new Set(options.allowedRepositoryIds)
    : new Set([defaultLeaderboardRepositoryId]);
  if (!allowedRepositoryIds.has(repositoryId)) {
    findings.push(finding(
      "critical",
      `Remote submission repository is not allow-listed: ${repositoryId}.`,
      "Use the default leaderboard repository or pass an explicit reviewed repository allow-list entry.",
      repositoryId
    ));
  }
  if (options.repoType !== undefined && options.repoType !== "dataset") {
    findings.push(finding(
      "critical",
      `Unsupported remote repository type: ${options.repoType}.`,
      "Use the dataset repository type for benchmark submission artifacts.",
      options.repoType
    ));
  }
  if (options.tokenEnvVar !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(options.tokenEnvVar)) {
    findings.push(finding(
      "critical",
      `Invalid credential environment variable: ${options.tokenEnvVar}.`,
      "Use an uppercase environment variable name so secrets stay out of command arguments.",
      options.tokenEnvVar
    ));
  }
  const publicTargets = new Set(options.submissionPackage.artifacts
    .filter((artifact) => artifact.kind === "metadata" || artifact.kind === "config" || artifact.kind === "trial_result")
    .map((artifact) => artifact.targetPath));
  for (const artifact of options.materialization.artifacts) {
    if (!publicTargets.has(artifact.targetPath)) {
      findings.push(finding(
        "critical",
        `Remote upload materialization contains non-public proof artifact: ${artifact.targetPath}.`,
        "Create a public-required-only materialization before preparing remote upload.",
        artifact.targetPath
      ));
    }
  }
  return findings;
}

function remoteSubmissionCommands(input: {
  readonly repositoryId: string;
  readonly repoType: "dataset";
  readonly localPath: string;
  readonly pathInRepo: string;
  readonly commitMessage: string;
  readonly commitDescription: string;
}): TerminalBenchSubmissionTransportCommand[] {
  return [
    transportCommand(
      "upload_pr",
      "Upload the materialized submission folder and create a remote pull request.",
      [
        "hf",
        "upload",
        input.repositoryId,
        input.localPath,
        input.pathInRepo,
        "--repo-type",
        input.repoType,
        "--create-pr",
        "--commit-message",
        input.commitMessage,
        "--commit-description",
        input.commitDescription
      ]
    )
  ];
}

function executionId(planId: string, createdAt: string, commandIds: readonly string[], status: string): string {
  return `tb_submission_transport_exec_${hashStrings([planId, createdAt, JSON.stringify(commandIds), status]).slice(0, 16)}`;
}

function remoteExecutionId(planId: string, createdAt: string, commandIds: readonly string[], status: string): string {
  return `tb_submission_remote_exec_${hashStrings([planId, createdAt, JSON.stringify(commandIds), status]).slice(0, 16)}`;
}

function skippedCommandResult(
  command: TerminalBenchSubmissionTransportCommand,
  skipReason: string
): TerminalBenchSubmissionTransportCommandExecutionResult {
  return cleanObject({
    id: command.id,
    description: command.description,
    command: command.command,
    skipped: true,
    skipReason
  }) as unknown as TerminalBenchSubmissionTransportCommandExecutionResult;
}

function transportCommand(
  id: string,
  description: string,
  command: readonly string[]
): TerminalBenchSubmissionTransportCommand {
  return { id, description, command };
}

function normalizeBranchName(value: string): string {
  const normalized = value.trim().replace(/\s+/g, "-").replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.includes("..")) {
    throw new Error(`Invalid submission transport branch name: ${value}`);
  }
  return normalized;
}

function normalizeRemotePathInRepo(value: string): string {
  const normalized = normalizePosixPath(value).replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.split("/").some((segment) => segment === "..")) {
    throw new Error(`Invalid remote submission path: ${value}`);
  }
  return normalized;
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith(path.sep) ? value : `${value}${path.sep}`;
}

function optionalNonEmptyText(value: string | undefined, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty.`);
  }
  return trimmed;
}

async function fileArtifact(
  kind: TerminalBenchSubmissionPackageArtifactKind,
  sourcePath: string,
  targetPath: string,
  description: string,
  required: boolean
): Promise<TerminalBenchSubmissionPackageArtifact> {
  const file = await readFileIfExists(sourcePath);
  return cleanObject({
    kind,
    targetPath,
    sourcePath,
    ...(file !== undefined ? { bytes: file.byteLength, sha256: sha256(file) } : {}),
    exists: file !== undefined,
    required,
    benchmarkPrivate: true,
    generated: false,
    description
  }) as unknown as TerminalBenchSubmissionPackageArtifact;
}

async function firstExistingPath(paths: readonly string[]): Promise<string | undefined> {
  for (const item of paths) {
    if (await pathExists(item)) {
      return item;
    }
  }
  return undefined;
}

async function readFileIfExists(filePath: string): Promise<Buffer | undefined> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

function hasDisallowedOverride(command: readonly string[]): boolean {
  const disallowed = new Set([
    "--global-timeout-multiplier",
    "--global-agent-timeout-sec",
    "--global-test-timeout-sec",
    "--timeout-multiplier",
    "--agent-timeout-multiplier",
    "--verifier-timeout-multiplier",
    "--agent-setup-timeout-multiplier",
    "--environment-build-timeout-multiplier",
    "--override-timeout-sec",
    "--max-timeout-sec",
    "--override-cpus",
    "--cpus",
    "--override-memory-mb",
    "--override-memory",
    "--override-storage-mb",
    "--override-storage",
    "--override-gpus"
  ]);
  return command.some((arg) => disallowed.has(arg));
}

function isTransportPushCommand(command: TerminalBenchSubmissionTransportCommand): boolean {
  const [executable, ...args] = command.command;
  return command.id === "push" || (executable === "git" && args.includes("push"));
}

function isRemoteSubmissionCommand(command: TerminalBenchSubmissionTransportCommand): boolean {
  const [executable, firstArg] = command.command;
  return command.id === "upload_pr" || (executable === "hf" && firstArg === "upload");
}

function sanitizeTransportCommandOutput(value: string): string {
  const redacted = value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, "$1[redacted]@")
    .replace(/(Authorization:\s*)(Bearer|Basic)\s+[^\s]+/gi, "$1$2 [redacted]")
    .replace(/((?:api[_-]?key|token|secret|password)=)(?:"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?|[^&\s'"])+/gi, "$1[redacted]")
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, "[redacted]");
  return redacted.length > maxTransportReceiptOutputChars
    ? `${redacted.slice(0, maxTransportReceiptOutputChars)}\n[transport output truncated]`
    : redacted;
}

function bridgeVerificationSummary(evidence: TerminalBenchOfficialRunEvidence): {
  readonly passed: number;
  readonly failed: number;
  readonly missing: number;
  readonly futureIntentFinalAnswers: number;
  readonly generatedArtifactStubs: number;
  readonly generatedArtifactStubTrials: number;
  readonly retryPolicyTrials: number;
  readonly retryPolicyPlanCount: number;
  readonly retryPolicyRetriesUsed: number;
  readonly retryPolicyExhausted: number;
  readonly retryPolicyIntegrityBlocked: number;
  readonly retryPolicyZeroBudgetBlocked: number;
  readonly retryFocusCounts: Readonly<Record<string, number>>;
  readonly retryStoppedReasonCounts: Readonly<Record<string, number>>;
} {
  type BridgeRetryPolicy = NonNullable<TerminalBenchOfficialRunEvidence["trials"][number]["bridgeVerificationRetryPolicy"]>;
  const totalTrials = Math.max(0, Math.floor(evidence.summary.totalTrials));
  const passed = Math.max(0, Math.floor(evidence.summary.bridgeVerificationPassed ?? 0));
  const failed = Math.max(0, Math.floor(evidence.summary.bridgeVerificationFailed ?? 0));
  const missing = Math.max(0, Math.floor(evidence.summary.bridgeVerificationMissing ?? totalTrials - passed - failed));
  const retryPolicies = evidence.trials
    .map((trial) => trial.bridgeVerificationRetryPolicy)
    .filter((policy): policy is BridgeRetryPolicy => policy !== undefined);
  const futureIntentFinalAnswers = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationFutureIntentFinalAnswers
      ?? evidence.trials.filter((trial) => (trial.bridgeVerification?.missingFields ?? []).includes("futureIntentFinalAnswer")).length
  ));
  const generatedArtifactStubTrials = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationGeneratedArtifactStubTrials
      ?? evidence.trials.filter((trial) => (trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0) > 0).length
  ));
  const generatedArtifactStubs = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationGeneratedArtifactStubs
      ?? evidence.trials.reduce(
        (total, trial) => total + (trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0),
        0
      )
  ));
  const retryPolicyTrials = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationRetryPolicyTrials ?? retryPolicies.length
  ));
  const retryPolicyPlanCount = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationRetryPolicyPlanCount ??
      retryPolicies.reduce((total, policy) => total + policy.planCount, 0)
  ));
  const retryPolicyRetriesUsed = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationRetryPolicyRetriesUsed ??
      retryPolicies.reduce((total, policy) => total + policy.retriesUsed, 0)
  ));
  const retryPolicyExhausted = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationRetryPolicyExhausted ??
      retryPolicies.filter((policy) => policy.retryExhausted).length
  ));
  const retryPolicyIntegrityBlocked = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationRetryPolicyIntegrityBlocked ??
      retryPolicies.filter((policy) => policy.retryIntegrityBlocked).length
  ));
  const retryPolicyZeroBudgetBlocked = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationRetryPolicyZeroBudgetBlocked ??
      retryPolicies.filter((policy) => policy.retryZeroBudgetBlocked).length
  ));
  const retryFocusCounts = evidence.summary.bridgeVerificationRetryFocusCounts ??
    mergeCountMaps(retryPolicies.map((policy) => policy.focusCounts));
  const retryStoppedReasonCounts = evidence.summary.bridgeVerificationRetryStoppedReasonCounts ??
    mergeCountMaps(retryPolicies.map((policy) => policy.stoppedReasonCounts));
  return {
    passed,
    failed,
    missing,
    futureIntentFinalAnswers,
    generatedArtifactStubs,
    generatedArtifactStubTrials,
    retryPolicyTrials,
    retryPolicyPlanCount,
    retryPolicyRetriesUsed,
    retryPolicyExhausted,
    retryPolicyIntegrityBlocked,
    retryPolicyZeroBudgetBlocked,
    retryFocusCounts,
    retryStoppedReasonCounts
  };
}

function mergeCountMaps(values: readonly Readonly<Record<string, number>>[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    for (const [key, count] of Object.entries(value)) {
      counts[key] = (counts[key] ?? 0) + Math.max(0, Math.floor(count));
    }
  }
  return counts;
}

function finding(
  severity: TerminalBenchSubmissionPackageFinding["severity"],
  message: string,
  remediation: string,
  evidenceRef?: string
): TerminalBenchSubmissionPackageFinding {
  return cleanObject({
    id: `tb_submission_finding_${hashStrings([severity, message, remediation, evidenceRef ?? ""]).slice(0, 12)}`,
    severity,
    message,
    remediation,
    evidenceRef
  }) as unknown as TerminalBenchSubmissionPackageFinding;
}

function countBy(values: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function slug(value: string): string {
  const clean = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean || "unknown";
}

function normalizePosixPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/g, "") || ".";
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function hashStrings(values: readonly string[]): string {
  const hash = createHash("sha256");
  for (const value of values) {
    hash.update(value);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
