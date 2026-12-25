import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createTerminalBenchSubmissionPackage,
  createTerminalBenchSubmissionRemotePlan,
  createTerminalBenchSubmissionTransportPlan,
  executeTerminalBenchSubmissionRemotePlan,
  executeTerminalBenchSubmissionTransportPlan,
  materializeTerminalBenchSubmissionPackage,
  summarizeTerminalBenchSubmissionMaterialization,
  summarizeTerminalBenchSubmissionPackage,
  summarizeTerminalBenchSubmissionRemoteExecution,
  summarizeTerminalBenchSubmissionRemotePlan,
  summarizeTerminalBenchSubmissionTransportExecution,
  summarizeTerminalBenchSubmissionTransportPlan,
  terminalBenchSubmissionMaterializationToJson,
  terminalBenchSubmissionPackageToJson,
  terminalBenchSubmissionRemoteExecutionToJson,
  terminalBenchSubmissionRemotePlanToJson,
  terminalBenchSubmissionTransportExecutionToJson,
  terminalBenchSubmissionTransportPlanToJson,
  type TerminalBenchOfficialRunEvidence,
  type TerminalBenchOfficialRunManifest,
  type TerminalBenchSubmissionMaterialization,
  type TerminalBenchSubmissionPackage,
  type TerminalBenchSubmissionRemotePlan,
  type TerminalBenchSubmissionTransportCommand,
  type TerminalBenchSubmissionTransportPlan
} from "@omega/bench";
import type { JsonObject } from "@omega/core";
import {
  officialManifestFromArgs,
  parseOfficialEvidence
} from "./bench-official-command.js";

export async function benchSubmissionPackageCommand(args: string[]): Promise<number> {
  const evidencePath = valueAfter(args, "--evidence") ?? firstPositionalArg(args, [
    "--evidence",
    "--manifest",
    "--gate-result",
    "--eval-result",
    "--dashboard",
    "--scheduled-run-record",
    "--agent-url",
    "--agent-name",
    "--agent-display-name",
    "--agent-org",
    "--agent-org-display-name",
    "--model",
    "--model-name",
    "--model-provider",
    "--model-display-name",
    "--model-org",
    "--model-org-display-name",
    "--agent-slug",
    "--model-slug",
    "--job-id",
    "--target-root",
    "--destination-root",
    "--materialize-root",
    "--out",
    "--materialization-out",
    "--metadata-out",
    "--config-out",
    "--metadata"
  ]);
  if (!evidencePath) {
    throw new Error("Usage: omega bench submission-package --evidence evidence.json --agent-url <url> --agent-name <name> --agent-org <org> --model-name <model> [--out package.json] [--materialize --materialization-out materialization.json]");
  }
  const evidence = parseOfficialEvidence(parseJsonOfFile(await readFile(evidencePath, "utf8"), evidencePath), evidencePath);
  const manifestPath = valueAfter(args, "--manifest");
  const manifest = manifestPath !== undefined ? await officialManifestFromArgs(args) : evidence.manifest;
  const submissionPackage = await createTerminalBenchSubmissionPackage({
    evidence,
    ...(manifest !== undefined ? { manifest } : {}),
    evidencePath,
    ...(manifestPath !== undefined ? { manifestPath } : {}),
    ...(valueAfter(args, "--gate-result") !== undefined ? { gatePath: valueAfter(args, "--gate-result")! } : {}),
    ...(valueAfter(args, "--eval-result") !== undefined ? { gatePath: valueAfter(args, "--eval-result")! } : {}),
    ...(valueAfter(args, "--dashboard") !== undefined ? { dashboardPath: valueAfter(args, "--dashboard")! } : {}),
    ...(valueAfter(args, "--scheduled-run-record") !== undefined ? { scheduledRunRecordPath: valueAfter(args, "--scheduled-run-record")! } : {}),
    agentUrl: requiredBenchSubmissionValue(args, "--agent-url", "agent URL"),
    agentDisplayName: valueAfter(args, "--agent-name") ?? valueAfter(args, "--agent-display-name") ?? "Omega Terminal Agent",
    agentOrgDisplayName: valueAfter(args, "--agent-org") ?? valueAfter(args, "--agent-org-display-name") ?? "Future AGI",
    models: benchSubmissionModelsFromArgs(args, evidence, manifest),
    ...(valueAfter(args, "--agent-slug") !== undefined ? { agentSlug: valueAfter(args, "--agent-slug")! } : {}),
    ...(valuesAfter(args, "--model-slug").length > 0 ? { modelSlugs: valuesAfter(args, "--model-slug") } : {}),
    ...(valueAfter(args, "--job-id") !== undefined ? { jobId: valueAfter(args, "--job-id")! } : {}),
    ...(valueAfter(args, "--target-root") !== undefined ? { targetRoot: valueAfter(args, "--target-root")! } : {}),
    ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchSubmissionPackageToJson(submissionPackage));
  }
  const metadataOut = valueAfter(args, "--metadata-out");
  if (metadataOut !== undefined) {
    await mkdir(path.dirname(metadataOut), { recursive: true });
    await writeFile(metadataOut, submissionPackage.metadataYaml, "utf8");
  }
  const configOut = valueAfter(args, "--config-out");
  if (configOut !== undefined) {
    await mkdir(path.dirname(configOut), { recursive: true });
    await writeFile(configOut, submissionPackage.configJson, "utf8");
  }
  const materializationOut = valueAfter(args, "--materialization-out");
  const materialization = hasFlag(args, "--materialize")
    ? await materializeTerminalBenchSubmissionPackage(submissionPackage, {
      destinationRoot: valueAfter(args, "--materialize-root") ?? valueAfter(args, "--destination-root") ?? ".",
      overwrite: hasFlag(args, "--overwrite"),
      dryRun: hasFlag(args, "--dry-run"),
      includeOptionalProofArtifacts: !hasFlag(args, "--public-required-only"),
      allowBlockedPackage: hasFlag(args, "--allow-blocked-package"),
      ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
    })
    : undefined;
  if (materializationOut !== undefined) {
    if (materialization === undefined) {
      throw new Error("submission-package --materialization-out requires --materialize.");
    }
    await writeJsonFile(materializationOut, terminalBenchSubmissionMaterializationToJson(materialization));
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      ...(metadataOut !== undefined ? { metadataOut } : {}),
      ...(configOut !== undefined ? { configOut } : {}),
      ...(materializationOut !== undefined ? { materializationOut } : {}),
      package: terminalBenchSubmissionPackageToJson(submissionPackage),
      summary: summarizeTerminalBenchSubmissionPackage(submissionPackage),
      ...(materialization !== undefined ? {
        materialization: terminalBenchSubmissionMaterializationToJson(materialization),
        materializationSummary: summarizeTerminalBenchSubmissionMaterialization(materialization)
      } : {})
    });
    if ((submissionPackage.status === "blocked" && !hasFlag(args, "--allow-blocked-package")) || materialization?.status === "blocked") {
      process.exitCode = 1;
      return 1;
    }
    return 0;
  }

  const summary = summarizeTerminalBenchSubmissionPackage(submissionPackage);
  process.stdout.write([
    `Terminal-Bench submission package: ${submissionPackage.status}`,
    `Package: ${submissionPackage.id}`,
    `Submission path: ${submissionPackage.submissionPath}`,
    `Job path: ${submissionPackage.jobPath}`,
    `Official evidence: ${submissionPackage.official.evidenceId}`,
    `Bridge verification: ${submissionPackage.official.bridgeVerification.passed} passed, ${submissionPackage.official.bridgeVerification.failed} failed, ${submissionPackage.official.bridgeVerification.missing} missing`,
    `Artifacts: ${submissionPackage.artifacts.length}`,
    `Missing required artifacts: ${String(summary.missingRequiredArtifacts ?? 0)}`,
    out !== undefined ? `Package written: ${out}` : undefined,
    metadataOut !== undefined ? `metadata.yaml written: ${metadataOut}` : undefined,
    configOut !== undefined ? `config.json written: ${configOut}` : undefined,
    materializationOut !== undefined ? `Materialization written: ${materializationOut}` : undefined,
    materialization !== undefined ? `Materialization: ${materialization.status}` : undefined,
    materialization !== undefined ? `Materialization root: ${materialization.destinationRoot}` : undefined,
    materialization !== undefined ? `Materialized artifacts: ${materialization.artifacts.length}` : undefined,
    submissionPackage.findings.length ? "" : undefined,
    submissionPackage.findings.length ? "Findings:" : undefined,
    ...submissionPackage.findings.map((finding) => `- ${finding.severity}: ${finding.message} ${finding.remediation}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  if ((submissionPackage.status === "blocked" && !hasFlag(args, "--allow-blocked-package")) || materialization?.status === "blocked") {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

export async function benchSubmissionTransportCommand(args: string[]): Promise<number> {
  const packagePath = valueAfter(args, "--package");
  const materializationPath = valueAfter(args, "--materialization");
  if (packagePath === undefined || materializationPath === undefined) {
    throw new Error("Usage: omega bench submission-transport --package submission-package.json --materialization materialization.json [--repo-path ./terminal-bench-2-leaderboard] [--json]");
  }
  const submissionPackage = parseSubmissionPackage(parseJsonOfFile(await readFile(packagePath, "utf8"), packagePath), packagePath);
  const materialization = parseSubmissionMaterialization(parseJsonOfFile(await readFile(materializationPath, "utf8"), materializationPath), materializationPath);
  const plan = createTerminalBenchSubmissionTransportPlan({
    submissionPackage,
    materialization,
    ...(valueAfter(args, "--repo-url") !== undefined ? { repositoryUrl: valueAfter(args, "--repo-url")! } : {}),
    ...(valueAfter(args, "--repo-path") !== undefined ? { localRepositoryPath: valueAfter(args, "--repo-path")! } : {}),
    ...(valueAfter(args, "--remote") !== undefined ? { remoteName: valueAfter(args, "--remote")! } : {}),
    ...(valueAfter(args, "--base-branch") !== undefined ? { baseBranch: valueAfter(args, "--base-branch")! } : {}),
    ...(valueAfter(args, "--branch-name") !== undefined ? { branchName: valueAfter(args, "--branch-name")! } : {}),
    ...(valueAfter(args, "--commit-message") !== undefined ? { commitMessage: valueAfter(args, "--commit-message")! } : {}),
    ...(valueAfter(args, "--pr-title") !== undefined ? { pullRequestTitle: valueAfter(args, "--pr-title")! } : {}),
    allowReviewRequiredPackage: hasFlag(args, "--allow-review-required-package"),
    ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchSubmissionTransportPlanToJson(plan));
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      plan: terminalBenchSubmissionTransportPlanToJson(plan),
      summary: summarizeTerminalBenchSubmissionTransportPlan(plan)
    });
    if (plan.status === "blocked") {
      process.exitCode = 1;
      return 1;
    }
    return 0;
  }
  process.stdout.write([
    `Terminal-Bench submission transport: ${plan.status}`,
    `Plan: ${plan.id}`,
    `Repository: ${plan.repositoryUrl}`,
    `Branch: ${plan.branchName}`,
    `Submission path: ${plan.submissionPath}`,
    `Materialized source: ${plan.materializedSubmissionPath}`,
    `Repository target: ${plan.repositorySubmissionPath}`,
    out !== undefined ? `Plan written: ${out}` : undefined,
    "",
    "Commands:",
    ...plan.commands.map((command) => `- ${command.command.map(shellQuoteCli).join(" ")}`),
    plan.findings.length ? "" : undefined,
    plan.findings.length ? "Findings:" : undefined,
    ...plan.findings.map((finding) => `- ${finding.severity}: ${finding.message} ${finding.remediation}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  if (plan.status === "blocked") {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

export async function benchSubmissionTransportExecuteCommand(args: string[]): Promise<number> {
  const planPath = valueAfter(args, "--plan") ?? firstPositionalArg(args, [
    "--plan",
    "--out",
    "--command",
    "--metadata"
  ]);
  if (planPath === undefined) {
    throw new Error("Usage: omega bench submission-transport-execute --plan transport.json [--execute] [--allow-push] [--json]");
  }
  const plan = parseSubmissionTransportPlan(parseJsonOfFile(await readFile(planPath, "utf8"), planPath), planPath);
  const commandIds = valuesAfter(args, "--command");
  const cliMetadata = metadataFromCliArgs(args);
  const execution = await executeTerminalBenchSubmissionTransportPlan({
    plan,
    execute: hasFlag(args, "--execute"),
    allowPush: hasFlag(args, "--allow-push"),
    allowReviewRequiredPlan: hasFlag(args, "--allow-review-required-plan"),
    ...(commandIds.length > 0 ? { commandIds } : {}),
    stopOnFailure: !hasFlag(args, "--continue-on-failure"),
    ...(hasFlag(args, "--execute") ? { executor: executeSubmissionTransportCommand } : {}),
    metadata: {
      source: "omega-cli",
      command: "bench submission-transport-execute",
      planPath,
      ...(cliMetadata ?? {})
    }
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchSubmissionTransportExecutionToJson(execution));
  }
  const summary = summarizeTerminalBenchSubmissionTransportExecution(execution);
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      execution: terminalBenchSubmissionTransportExecutionToJson(execution),
      summary
    });
    if (execution.status === "blocked" || execution.status === "failed") {
      process.exitCode = 1;
      return 1;
    }
    return 0;
  }
  process.stdout.write([
    `Terminal-Bench submission transport execution: ${execution.status}`,
    `Execution: ${execution.id}`,
    `Plan: ${execution.planId}`,
    `Execute: ${execution.execute ? "yes" : "no"}`,
    `Push allowed: ${execution.allowPush ? "yes" : "no"}`,
    out !== undefined ? `Execution receipt written: ${out}` : undefined,
    "",
    "Commands:",
    ...execution.commandResults.map((result) => {
      const suffix = result.skipped
        ? `skipped=${result.skipReason ?? "unspecified"}`
        : `exit=${result.exitCode ?? "unknown"}`;
      return `- ${result.id}: ${suffix}`;
    }),
    execution.findings.length ? "" : undefined,
    execution.findings.length ? "Findings:" : undefined,
    ...execution.findings.map((finding) => `- ${finding.severity}: ${finding.message} ${finding.remediation}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  if (execution.status === "blocked" || execution.status === "failed") {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

export async function benchSubmissionRemoteCommand(args: string[]): Promise<number> {
  const packagePath = valueAfter(args, "--package");
  const materializationPath = valueAfter(args, "--materialization");
  if (packagePath === undefined || materializationPath === undefined) {
    throw new Error("Usage: omega bench submission-remote --package submission-package.json --materialization materialization.json [--repository-id org/dataset] [--json]");
  }
  const submissionPackage = parseSubmissionPackage(parseJsonOfFile(await readFile(packagePath, "utf8"), packagePath), packagePath);
  const materialization = parseSubmissionMaterialization(parseJsonOfFile(await readFile(materializationPath, "utf8"), materializationPath), materializationPath);
  const plan = createTerminalBenchSubmissionRemotePlan({
    submissionPackage,
    materialization,
    ...(valueAfter(args, "--repository-id") !== undefined ? { repositoryId: valueAfter(args, "--repository-id")! } : {}),
    ...(valueAfter(args, "--local-path") !== undefined ? { localPath: valueAfter(args, "--local-path")! } : {}),
    ...(valueAfter(args, "--path-in-repo") !== undefined ? { pathInRepo: valueAfter(args, "--path-in-repo")! } : {}),
    ...(valueAfter(args, "--token-env") !== undefined ? { tokenEnvVar: valueAfter(args, "--token-env")! } : {}),
    ...(valuesAfter(args, "--allow-repository-id").length > 0 ? { allowedRepositoryIds: valuesAfter(args, "--allow-repository-id") } : {}),
    ...(valueAfter(args, "--commit-message") !== undefined ? { commitMessage: valueAfter(args, "--commit-message")! } : {}),
    ...(valueAfter(args, "--commit-description") !== undefined ? { commitDescription: valueAfter(args, "--commit-description")! } : {}),
    allowReviewRequiredPackage: hasFlag(args, "--allow-review-required-package"),
    ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchSubmissionRemotePlanToJson(plan));
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      plan: terminalBenchSubmissionRemotePlanToJson(plan),
      summary: summarizeTerminalBenchSubmissionRemotePlan(plan)
    });
    if (plan.status === "blocked") {
      process.exitCode = 1;
      return 1;
    }
    return 0;
  }
  process.stdout.write([
    `Terminal-Bench remote submission: ${plan.status}`,
    `Plan: ${plan.id}`,
    `Repository: ${plan.repositoryId}`,
    `Path: ${plan.pathInRepo}`,
    `Local source: ${plan.localPath}`,
    `Credential env: ${plan.tokenEnvVar}`,
    out !== undefined ? `Plan written: ${out}` : undefined,
    "",
    "Commands:",
    ...plan.commands.map((command) => `- ${command.command.map(shellQuoteCli).join(" ")}`),
    plan.findings.length ? "" : undefined,
    plan.findings.length ? "Findings:" : undefined,
    ...plan.findings.map((finding) => `- ${finding.severity}: ${finding.message} ${finding.remediation}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  if (plan.status === "blocked") {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

export async function benchSubmissionRemoteExecuteCommand(args: string[]): Promise<number> {
  const planPath = valueAfter(args, "--plan") ?? firstPositionalArg(args, [
    "--plan",
    "--out",
    "--command",
    "--metadata"
  ]);
  if (planPath === undefined) {
    throw new Error("Usage: omega bench submission-remote-execute --plan remote-plan.json [--execute] [--allow-remote] [--json]");
  }
  const plan = parseSubmissionRemotePlan(parseJsonOfFile(await readFile(planPath, "utf8"), planPath), planPath);
  const commandIds = valuesAfter(args, "--command");
  const cliMetadata = metadataFromCliArgs(args);
  const execution = await executeTerminalBenchSubmissionRemotePlan({
    plan,
    execute: hasFlag(args, "--execute"),
    allowRemote: hasFlag(args, "--allow-remote"),
    allowReviewRequiredPlan: hasFlag(args, "--allow-review-required-plan"),
    ...(commandIds.length > 0 ? { commandIds } : {}),
    stopOnFailure: !hasFlag(args, "--continue-on-failure"),
    ...(hasFlag(args, "--execute") ? { executor: executeSubmissionTransportCommand } : {}),
    metadata: {
      source: "omega-cli",
      command: "bench submission-remote-execute",
      planPath,
      ...(cliMetadata ?? {})
    }
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchSubmissionRemoteExecutionToJson(execution));
  }
  const summary = summarizeTerminalBenchSubmissionRemoteExecution(execution);
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      execution: terminalBenchSubmissionRemoteExecutionToJson(execution),
      summary
    });
    if (execution.status === "blocked" || execution.status === "failed") {
      process.exitCode = 1;
      return 1;
    }
    return 0;
  }
  process.stdout.write([
    `Terminal-Bench remote submission execution: ${execution.status}`,
    `Execution: ${execution.id}`,
    `Plan: ${execution.planId}`,
    `Execute: ${execution.execute ? "yes" : "no"}`,
    `Remote allowed: ${execution.allowRemote ? "yes" : "no"}`,
    out !== undefined ? `Execution receipt written: ${out}` : undefined,
    "",
    "Commands:",
    ...execution.commandResults.map((result) => {
      const suffix = result.skipped
        ? `skipped=${result.skipReason ?? "unspecified"}`
        : `exit=${result.exitCode ?? "unknown"}`;
      return `- ${result.id}: ${suffix}`;
    }),
    execution.findings.length ? "" : undefined,
    execution.findings.length ? "Findings:" : undefined,
    ...execution.findings.map((finding) => `- ${finding.severity}: ${finding.message} ${finding.remediation}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  if (execution.status === "blocked" || execution.status === "failed") {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

function parseSubmissionPackage(raw: unknown, label: string): TerminalBenchSubmissionPackage {
  const submissionPackage = isJsonObject(raw) && isJsonObject(raw.package) ? raw.package : raw;
  if (
    !isJsonObject(submissionPackage) ||
    typeof submissionPackage.id !== "string" ||
    typeof submissionPackage.status !== "string" ||
    typeof submissionPackage.submissionPath !== "string" ||
    typeof submissionPackage.jobPath !== "string" ||
    !Array.isArray(submissionPackage.artifacts)
  ) {
    throw new Error(`Submission package file must contain a package with id, status, paths, and artifacts: ${label}`);
  }
  return submissionPackage as unknown as TerminalBenchSubmissionPackage;
}

function parseSubmissionMaterialization(raw: unknown, label: string): TerminalBenchSubmissionMaterialization {
  const materialization = isJsonObject(raw) && isJsonObject(raw.materialization) ? raw.materialization : raw;
  if (
    !isJsonObject(materialization) ||
    typeof materialization.id !== "string" ||
    typeof materialization.packageId !== "string" ||
    typeof materialization.status !== "string" ||
    typeof materialization.destinationRoot !== "string" ||
    !Array.isArray(materialization.artifacts)
  ) {
    throw new Error(`Submission materialization file must contain materialization with id, packageId, status, destinationRoot, and artifacts: ${label}`);
  }
  return materialization as unknown as TerminalBenchSubmissionMaterialization;
}

function parseSubmissionTransportPlan(raw: unknown, label: string): TerminalBenchSubmissionTransportPlan {
  const plan = isJsonObject(raw) && isJsonObject(raw.plan) ? raw.plan : raw;
  if (
    !isJsonObject(plan) ||
    typeof plan.id !== "string" ||
    typeof plan.status !== "string" ||
    typeof plan.repositoryUrl !== "string" ||
    typeof plan.localRepositoryPath !== "string" ||
    typeof plan.branchName !== "string" ||
    typeof plan.submissionPath !== "string" ||
    !Array.isArray(plan.commands)
  ) {
    throw new Error(`Submission transport plan file must contain plan with id, status, repository paths, branch, submission path, and commands: ${label}`);
  }
  return plan as unknown as TerminalBenchSubmissionTransportPlan;
}

function parseSubmissionRemotePlan(raw: unknown, label: string): TerminalBenchSubmissionRemotePlan {
  const plan = isJsonObject(raw) && isJsonObject(raw.plan) ? raw.plan : raw;
  if (
    !isJsonObject(plan) ||
    typeof plan.id !== "string" ||
    typeof plan.status !== "string" ||
    typeof plan.repositoryId !== "string" ||
    typeof plan.repoType !== "string" ||
    typeof plan.localPath !== "string" ||
    typeof plan.pathInRepo !== "string" ||
    !Array.isArray(plan.commands)
  ) {
    throw new Error(`Remote submission plan file must contain plan with id, status, repository, local path, remote path, and commands: ${label}`);
  }
  return plan as unknown as TerminalBenchSubmissionRemotePlan;
}

function benchSubmissionModelsFromArgs(
  args: readonly string[],
  evidence: TerminalBenchOfficialRunEvidence,
  manifest: TerminalBenchOfficialRunManifest | undefined
): Array<{ readonly modelName: string; readonly modelProvider: string; readonly modelDisplayName: string; readonly modelOrgDisplayName: string }> {
  const modelNames = valuesAfter(args, "--model-name");
  const fallbackModel = valueAfter(args, "--model") ?? manifest?.model ?? evidence.metadata.modelName;
  const names = modelNames.length > 0 ? modelNames : fallbackModel !== undefined ? [fallbackModel] : [];
  if (names.length === 0) {
    throw new Error("submission-package requires --model-name or an official manifest/evidence model.");
  }
  const providers = valuesAfter(args, "--model-provider");
  const displayNames = valuesAfter(args, "--model-display-name");
  const orgs = valuesAfter(args, "--model-org").concat(valuesAfter(args, "--model-org-display-name"));
  return names.map((modelName, index) => {
    const provider = providers[index] ?? providerFromModelName(modelName);
    return {
      modelName,
      modelProvider: provider,
      modelDisplayName: displayNames[index] ?? modelName,
      modelOrgDisplayName: orgs[index] ?? provider
    };
  });
}

function providerFromModelName(modelName: string): string {
  const provider = modelName.split("/")[0]?.trim();
  return provider || "unknown";
}

function requiredBenchSubmissionValue(args: readonly string[], flag: string, label: string): string {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    throw new Error(`submission-package requires ${flag} (${label}).`);
  }
  return value;
}

function executeSubmissionTransportCommand(
  command: TerminalBenchSubmissionTransportCommand
): Promise<{ readonly exitCode: number; readonly stdout?: string; readonly stderr?: string }> {
  const [executable, ...args] = command.command;
  if (executable === undefined) {
    return Promise.resolve({ exitCode: 1, stderr: "Submission transport command is empty." });
  }
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd: command.cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      resolve({ exitCode: 1, stderr: maskCaughtErrorText(error, error.message) });
    });
    child.on("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        ...(stdout.length > 0 ? { stdout } : {}),
        ...(stderr.length > 0 ? { stderr } : {})
      });
    });
  });
}

function metadataFromCliArgs(args: readonly string[]): JsonObject | undefined {
  const raw = valueAfter(args, "--metadata");
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--metadata must be a JSON object.");
  }
  return parsed;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (arg.startsWith("-")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function shellQuoteCli(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const outputDir = path.dirname(outputPath);
  const tempPath = path.join(outputDir, `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(outputDir, { recursive: true });
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
import { parseJsonOfFile } from "./json-file.js";
