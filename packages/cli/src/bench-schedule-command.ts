import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createTerminalBenchAttemptStrategyFeedback,
  createTerminalBenchDashboard,
  createTerminalBenchOfficialGateResultForPolicyPreset,
  createTerminalBenchOfficialFailureFeedback,
  createTerminalBenchOfficialRunExecutionReceipt,
  createTerminalBenchScoreLoopPlan,
  createTerminalBenchScheduledRunPlan,
  createTerminalBenchScheduledRunPreflight,
  createTerminalBenchTop5PriorityPlan,
  formatTerminalBenchScheduledRunPlan,
  importTerminalBenchOfficialRunEvidence,
  listTerminalBenchPolicyPresets,
  parseTerminalBenchHarborRepairProof,
  runTerminalBenchScheduledRunCycle,
  summarizeTerminalBenchScheduledRunPreflight,
  summarizeTerminalBenchScheduledRunNextAction,
  summarizeTerminalBenchScheduledRunRecord,
  terminalBenchAttemptStrategyFeedbackToJson,
  terminalBenchAttemptFeedbackBridgeHint,
  terminalBenchAttemptStrategyIdsFromFeedback,
  terminalBenchOfficialFailureFeedbackToJson,
  terminalBenchOfficialRunExecutionReceiptToJson,
  terminalBenchScoreLoopPlanToJson,
  terminalBenchScheduledRunPlanToJson,
  terminalBenchScheduledRunPreflightToJson,
  terminalBenchTop5PriorityPlanToJson,
  type TerminalBenchScheduleCadence,
  type TerminalBenchHarborRepairProof,
  type TerminalBenchOfficialRunManifest,
  type TerminalBenchScheduledRunPreflightCredentialSource,
  type TerminalBenchScheduledRunPreflightModelCredential,
  type TerminalBenchScheduledRunPreflightOmegaBridgeBuild,
  type TerminalBenchScheduledRunPlan,
  type TerminalBenchScheduledRunPlanOptions,
  type TerminalBenchScheduledRunRecord,
  type TerminalBenchScheduledRunRecordStore,
  type TerminalBenchScheduledRunRecordStatus
} from "@omega/bench";
import type { JsonObject } from "@omega/core";
import {
  closeTerminalBenchRunStore,
  terminalBenchScheduledRunRecordStoreFromPath,
  withTerminalBenchScheduledRunRecordStore
} from "./bench-run-stores.js";
import { envKeys, loadEnvFile } from "./cli-env.js";
import {
  officialRunKindFromArg,
  runnerEnvRecord,
  terminalBenchOfficialRunOptionsFromArgs
} from "./bench-official-command.js";

const OMEGA_BRIDGE_BUILD_REQUIRED_EXPORTS = [
  "createTerminalBenchBridgeAssetGroundingPreflightCommand",
  "createTerminalBenchInitialAssetGroundingPreflightInstructions",
  "selectTerminalBenchInitialAssetGroundingPreflightToken"
] as const;

export async function benchSchedulePlanCommand(args: string[]): Promise<number> {
  const plan = createTerminalBenchScheduledRunPlan(terminalBenchSchedulePlanOptionsFromArgs(args));

  const out = valueAfter(args, "--out") ?? (hasFlag(args, "--write-plan") ? plan.paths.planPath : undefined);
  if (out !== undefined) {
    await writeJsonFile(out, plan);
  }
  const manifestOut = valueAfter(args, "--manifest-out") ?? (hasFlag(args, "--write-manifest") ? plan.paths.manifestPath : undefined);
  if (manifestOut !== undefined) {
    await writeJsonFile(manifestOut, plan.manifest);
  }
  const recordStorePath = valueAfter(args, "--schedule-run-store") ?? valueAfter(args, "--scheduled-run-store");
  const record = recordStorePath !== undefined || hasFlag(args, "--record")
    ? await withTerminalBenchScheduledRunRecordStore(recordStorePath ?? ".omega/bench-scheduled-runs.json", (store) => store.save({
      plan,
      ...(valueAfter(args, "--record-status") !== undefined ? { status: scheduledRunRecordStatusFromArg(valueAfter(args, "--record-status")!) } : {}),
      ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
    }))
    : undefined;

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      ...(manifestOut !== undefined ? { manifestOut } : {}),
      ...(record !== undefined ? { recordStore: recordStorePath ?? ".omega/bench-scheduled-runs.json", record: summarizeTerminalBenchScheduledRunRecord(record) } : {}),
      plan: terminalBenchScheduledRunPlanToJson(plan)
    });
    return 0;
  }

  process.stdout.write([
    formatTerminalBenchScheduledRunPlan(plan),
    out !== undefined ? `Plan written: ${out}` : undefined,
    manifestOut !== undefined ? `Manifest written: ${manifestOut}` : undefined,
    record !== undefined ? `Scheduled run recorded: ${record.id} (${record.status})` : undefined
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return 0;
}

export async function benchSchedulePreflightCommand(args: string[]): Promise<number> {
  const runStorePath = valueAfter(args, "--schedule-run-store") ?? valueAfter(args, "--scheduled-run-store");
  const planOptions = runStorePath !== undefined
    ? await withTerminalBenchScheduledRunRecordStore(runStorePath, (store) => terminalBenchSchedulePlanOptionsWithStoredLastRun(args, store, "schedule-preflight"))
    : terminalBenchSchedulePlanOptionsFromArgs(args, undefined, "schedule-preflight");
  const plan = createTerminalBenchScheduledRunPlan(planOptions);
  const allowNotDue = hasFlag(args, "--allow-not-due");
  const allowExistingOutputDir = hasFlag(args, "--allow-existing-output-dir");
  const harnessProvenanceVerified = hasFlag(args, "--harness-provenance-verified");
  const datasetRevisionVerified = hasFlag(args, "--dataset-revision-verified");
  const envFilePath = benchRunnerEnvFilePath(args);
  const preflightEnvFile = await loadRunnerEnvFileForPreflight(envFilePath);
  const runnerEnv = runnerEnvRecord(plan.manifest.runnerEnv);
  const modelCredential = modelCredentialAvailabilityForPreflight(plan, preflightEnvFile.env, runnerEnv);
  const omegaBridgeBuild = await omegaBridgeBuildAvailabilityForPreflight(plan);
  const executableAvailable = await commandAvailable(plan.manifest.executable);
  const dockerAvailable = await commandAvailable("docker");
  const outputDirectoryFresh = await checkDirectoryFresh(plan.outputDir);
  const outputDirectoryWritable = await checkDirectoryWritable(plan.outputDir);
  const runnerVersion = executableAvailable ? await commandOutputFirstLine(plan.manifest.executable, ["--version"]) : undefined;
  const dockerVersion = dockerAvailable ? await commandOutputFirstLine("docker", ["--version"]) : undefined;
  const dockerDaemonAvailable = dockerAvailable ? await commandSucceeds("docker", ["info"]) : false;
  const preflight = createTerminalBenchScheduledRunPreflight({
    plan,
    allowNotDue,
    executableAvailable,
    ...(runnerVersion !== undefined ? { runnerVersion } : {}),
    dockerAvailable,
    dockerDaemonAvailable,
    ...(dockerVersion !== undefined ? { dockerVersion } : {}),
    outputDirectoryWritable,
    outputDirectoryFresh,
    allowExistingOutputDir,
    harnessProvenanceVerified,
    datasetRevisionVerified,
    ...(valuesAfter(args, "--allowed-run-kind").length > 0 ? { allowedRunKinds: valuesAfter(args, "--allowed-run-kind").map(officialRunKindFromArg) } : {}),
    ...(envFilePath !== undefined
      ? {
        runnerEnvFile: {
          path: envFilePath,
          ...(preflightEnvFile.loaded !== undefined ? { loaded: preflightEnvFile.loaded } : {}),
          keys: preflightEnvFile.keys,
          ...(preflightEnvFile.error !== undefined ? { error: preflightEnvFile.error } : {})
        }
      }
      : {}),
    ...(modelCredential !== undefined ? { modelCredential } : {}),
    ...(omegaBridgeBuild !== undefined ? { omegaBridgeBuild } : {}),
    metadata: {
      source: "omega-cli",
      command: "bench schedule-preflight",
      checkedExecutable: plan.manifest.executable,
      checkedDocker: "docker",
      allowNotDue,
      allowExistingOutputDir,
      harnessProvenanceVerified,
      datasetRevisionVerified,
      runnerEnvFileLoaded: envFilePath !== undefined && preflightEnvFile.loaded === true,
      ...(envFilePath !== undefined ? { runnerEnvFilePath: envFilePath } : {}),
      ...(preflightEnvFile.keys.length > 0 ? { runnerEnvFileKeys: [...preflightEnvFile.keys] } : {}),
      ...(preflightEnvFile.error !== undefined ? { runnerEnvFileError: preflightEnvFile.error } : {}),
      ...(modelCredential !== undefined
        ? {
          modelCredentialEnvKey: modelCredential.envKey,
          modelCredentialAvailable: modelCredential.available === true,
          ...(modelCredential.source !== undefined ? { modelCredentialSource: modelCredential.source } : {})
        }
        : {}),
      ...(omegaBridgeBuild !== undefined
        ? {
          omegaBridgeBuildChecked: omegaBridgeBuild.checked === true,
          omegaBridgeBuildReady: omegaBridgeBuild.ready === true,
          ...(omegaBridgeBuild.bridgePath !== undefined ? { omegaBridgePath: omegaBridgeBuild.bridgePath } : {}),
          ...(omegaBridgeBuild.benchDistIndexPath !== undefined ? { omegaBenchDistIndexPath: omegaBridgeBuild.benchDistIndexPath } : {}),
          ...(omegaBridgeBuild.benchDistAssetPreflightPath !== undefined ? { omegaBenchDistAssetPreflightPath: omegaBridgeBuild.benchDistAssetPreflightPath } : {}),
          ...(omegaBridgeBuild.missingExports !== undefined && omegaBridgeBuild.missingExports.length > 0 ? { omegaBridgeBuildMissingExports: [...omegaBridgeBuild.missingExports] } : {}),
          ...(omegaBridgeBuild.error !== undefined ? { omegaBridgeBuildError: omegaBridgeBuild.error } : {})
        }
        : {})
    }
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, terminalBenchScheduledRunPreflightToJson(preflight));
  }
  if (hasFlag(args, "--write-plan")) {
    await writeJsonFile(plan.paths.planPath, terminalBenchScheduledRunPlanToJson(plan));
  }
  if (hasFlag(args, "--write-manifest")) {
    await writeJsonFile(plan.paths.manifestPath, plan.manifest);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      preflight: terminalBenchScheduledRunPreflightToJson(preflight),
      summary: summarizeTerminalBenchScheduledRunPreflight(preflight)
    });
    if (preflight.status === "blocked") {
      process.exitCode = 1;
    }
    return verdictCode(preflight.status === "blocked" ? 1 : 0);
  }
  process.stdout.write([
    `Scheduled benchmark preflight: ${preflight.status}`,
    `Schedule: ${preflight.scheduleId}`,
    `Run: ${preflight.runId}`,
    `Due: ${preflight.due ? "yes" : "no"} (${preflight.dueReason})`,
    `Leaderboard eligible: ${preflight.leaderboardEligible ? "yes" : "no"}`,
    `Command: ${preflight.command.map(shellQuoteCli).join(" ")}`,
    `Output: ${preflight.outputDir}`,
    out !== undefined ? `Preflight written: ${out}` : undefined,
    "",
    "Checks:",
    ...preflight.checks.map((check) => `- ${check.id}: ${check.status} - ${check.message}`),
    preflight.findings.length ? "" : undefined,
    preflight.findings.length ? "Findings:" : undefined,
    ...preflight.findings.map((finding) => `- ${finding.severity}: ${finding.message} ${finding.remediation}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  if (preflight.status === "blocked") {
    process.exitCode = 1;
    return 1;
  }
  return 0;
}

export async function benchScheduleRunCommand(args: string[]): Promise<number> {
  const storePath = valueAfter(args, "--schedule-run-store") ?? valueAfter(args, "--scheduled-run-store") ?? ".omega/bench-scheduled-runs.json";
  const runStore = await terminalBenchScheduledRunRecordStoreFromPath(storePath);
  try {
    const planOptions = await terminalBenchSchedulePlanOptionsWithStoredLastRun(args, runStore, "schedule-run");
    const executor = hasFlag(args, "--execute")
      ? async (plan: TerminalBenchScheduledRunPlan) => {
        const startedAt = new Date().toISOString();
        const receiptPath = valueAfter(args, "--receipt-out") ?? plan.paths.receiptPath;
        const importRequested = hasFlag(args, "--import") || hasFlag(args, "--gate") || hasFlag(args, "--dashboard");
        const runDir = officialRunDirFromScheduleManifest(plan);
        const envFilePath = benchRunnerEnvFilePath(args);
        const fileEnv = await loadEnvFile(envFilePath);
        const loadedEnvKeys = envKeys(fileEnv);
        const executionEnv = runnerExecutionEnv(fileEnv, runnerEnvRecord(plan.manifest.runnerEnv));
        await writeJsonFile(plan.paths.planPath, plan);
        await writeJsonFile(plan.paths.manifestPath, plan.manifest);
        const exitCode = await spawnInherited(plan.manifest.executable, plan.manifest.args, executionEnv);
        const endedAt = new Date().toISOString();
        let evidence: Awaited<ReturnType<typeof importTerminalBenchOfficialRunEvidence>> | undefined;
        let importError: string | undefined;
        if (importRequested) {
          try {
            evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: plan.manifest });
          } catch (error) {
            importError = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
          }
        }
        if (evidence !== undefined) {
          await writeJsonFile(plan.paths.evidencePath, evidence);
        }
        const controllerArtifacts = evidence !== undefined
          ? await writeScheduleRunControllerArtifacts({
            args,
            plan,
            evidence,
            evidencePath: plan.paths.evidencePath
          })
          : {};
        const receipt = createTerminalBenchOfficialRunExecutionReceipt({
          manifest: plan.manifest,
          startedAt,
          endedAt,
          exitCode,
          expectedRunDir: runDir,
          importAttempted: importRequested,
          ...(evidence !== undefined ? { evidence } : {}),
          ...(evidence !== undefined ? { evidencePath: plan.paths.evidencePath } : {}),
          metadata: {
            source: "omega-cli",
            command: "bench schedule-run",
            scheduleId: plan.scheduleId,
            runId: plan.runId,
            presetId: plan.presetId,
            runnerExitCode: exitCode,
            runnerStatus: exitCode === 0 ? "succeeded" : "failed",
            ...(importError !== undefined ? { importError } : {}),
            envFileLoaded: envFilePath !== undefined,
            ...(envFilePath !== undefined ? { envFilePath } : {}),
            ...(loadedEnvKeys.length > 0 ? { envFileKeys: loadedEnvKeys } : {})
          }
        });
        await writeJsonFile(receiptPath, terminalBenchOfficialRunExecutionReceiptToJson(receipt));
        if (importRequested && evidence === undefined && importError !== undefined) {
          return {
            exitCode: exitCode === 0 ? 1 : exitCode,
            startedAt,
            endedAt,
            receiptPath,
            error: exitCode === 0
              ? `Official benchmark import failed: ${importError}`
              : `Official benchmark command exited with code ${maskEchoedSpan(exitCode)}; import failed: ${importError}`
          };
        }
        const gateResult = evidence !== undefined && (hasFlag(args, "--gate") || hasFlag(args, "--dashboard"))
          ? createTerminalBenchOfficialGateResultForPolicyPreset(evidence, plan.presetId)
          : undefined;
        if (gateResult !== undefined) {
          await writeJsonFile(plan.paths.evalResultPath, withOmegaEvidenceIntegrity(gateResult.evalResult));
        }
        if (evidence !== undefined && hasFlag(args, "--dashboard")) {
          const harborRepairProofPaths = harborRepairProofPathsFromArgs(args);
          const harborRepairProofs = await loadHarborRepairProofs(harborRepairProofPaths);
          await writeJsonFile(plan.paths.dashboardPath, createTerminalBenchDashboard({
            officialEvidence: [evidence],
            officialGates: gateResult !== undefined ? [gateResult] : [],
            harborRepairProofs,
            policyPresets: listTerminalBenchPolicyPresets(),
            metadata: {
              source: "omega-cli",
              command: "bench schedule-run",
              scheduleId: plan.scheduleId,
              runId: plan.runId,
              ...(harborRepairProofPaths.length > 0 ? { harborRepairProofPaths } : {})
            }
          }));
        }
        return {
          exitCode,
          startedAt,
          endedAt,
          receiptPath,
          ...(evidence !== undefined ? { evidencePath: plan.paths.evidencePath } : {}),
          ...controllerArtifacts.paths,
          ...(gateResult !== undefined ? { evalResultPath: plan.paths.evalResultPath } : {}),
          ...(evidence !== undefined && hasFlag(args, "--dashboard") ? { dashboardPath: plan.paths.dashboardPath } : {}),
          ...(controllerArtifacts.summary !== undefined ? { controllerSummary: controllerArtifacts.summary } : {}),
          ...(exitCode !== 0 ? { error: `Official benchmark command exited with code ${exitCode}.` } : {}),
          metadata: {
            imported: evidence !== undefined,
            officialFailureFeedback: controllerArtifacts.paths?.officialFailureFeedbackPath !== undefined,
            attemptFeedback: controllerArtifacts.paths?.attemptFeedbackPath !== undefined,
            scoreLoop: controllerArtifacts.paths?.scoreLoopPath !== undefined,
            top5PriorityPlan: controllerArtifacts.paths?.top5PriorityPlanPath !== undefined,
            gated: gateResult !== undefined,
            dashboard: evidence !== undefined && hasFlag(args, "--dashboard"),
            ...(controllerArtifacts.summary !== undefined ? { scoreLoopSummary: controllerArtifacts.summary } : {}),
            envFileLoaded: envFilePath !== undefined,
            ...(envFilePath !== undefined ? { envFilePath } : {}),
            ...(loadedEnvKeys.length > 0 ? { envFileKeys: loadedEnvKeys } : {})
          }
        };
      }
      : undefined;
    const record = await runTerminalBenchScheduledRunCycle({
      ...planOptions,
      runStore,
      execute: hasFlag(args, "--execute"),
      recordSkippedRuns: true,
      recordPlannedRuns: true,
      ...(executor !== undefined ? { executor } : {})
    });

    if (hasFlag(args, "--json")) {
      writeJson({
        store: storePath,
        record: summarizeTerminalBenchScheduledRunRecord(record)
      });
      return 0;
    }

    process.stdout.write([
      `Scheduled benchmark run: ${record.status}`,
      `Schedule: ${record.scheduleId}`,
      `Run: ${record.runId}`,
      `Due: ${record.due ? "yes" : "no"} (${record.dueReason})`,
      record.exitCode !== undefined ? `Exit code: ${record.exitCode}` : undefined,
      record.error !== undefined ? `Error: ${record.error}` : undefined,
      `Store: ${storePath}`,
      `Manifest: ${record.plan.paths.manifestPath}`,
      `Receipt: ${record.receiptPath ?? record.plan.paths.receiptPath}`,
      `Evidence: ${record.evidencePath ?? record.plan.paths.evidencePath}`,
      record.officialFailureFeedbackPath !== undefined ? `Official failure feedback: ${record.officialFailureFeedbackPath}` : undefined,
      record.attemptFeedbackPath !== undefined ? `Attempt feedback: ${record.attemptFeedbackPath}` : undefined,
      record.scoreLoopPath !== undefined ? `Score loop: ${record.scoreLoopPath}` : undefined,
      record.top5PriorityPlanPath !== undefined ? `Top-5 priority plan: ${record.top5PriorityPlanPath}` : undefined,
      record.controllerSummary !== undefined ? `Controller action: ${String(record.controllerSummary.decisionAction ?? "unknown")}` : undefined,
      record.controllerSummary?.selectedTop5Module !== undefined ? `Top-5 module: ${String(record.controllerSummary.selectedTop5Module)}` : undefined,
      record.controllerSummary?.top5NextCommand !== undefined ? `Top-5 next command: ${String(record.controllerSummary.top5NextCommand)}` : undefined,
      `Eval result: ${record.evalResultPath ?? record.plan.paths.evalResultPath}`,
      `Dashboard: ${record.dashboardPath ?? record.plan.paths.dashboardPath}`
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
    return 0;
  } finally {
    closeTerminalBenchRunStore(runStore);
  }
}

export async function benchScheduleRunsCommand(args: string[]): Promise<number> {
  const storePath = valueAfter(args, "--schedule-run-store") ?? valueAfter(args, "--scheduled-run-store") ?? ".omega/bench-scheduled-runs.json";
  const nextActionsRequested = hasFlag(args, "--next-actions") || hasFlag(args, "--next-action");
  const records = await withTerminalBenchScheduledRunRecordStore(storePath, (store) => store.list({
    ...(valueAfter(args, "--schedule-id") !== undefined ? { scheduleId: valueAfter(args, "--schedule-id")! } : {}),
    ...(valueAfter(args, "--preset") !== undefined ? { presetId: valueAfter(args, "--preset")! } : {}),
    ...(valueAfter(args, "--run-id") !== undefined ? { runId: valueAfter(args, "--run-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: scheduledRunRecordStatusFromArg(valueAfter(args, "--status")!) } : {}),
    ...(hasFlag(args, "--due") ? { due: true } : {}),
    ...(hasFlag(args, "--not-due") ? { due: false } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  }));

  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      count: records.length,
      records: records.map(summarizeTerminalBenchScheduledRunRecord),
      ...(nextActionsRequested ? { nextActions: records.map(summarizeTerminalBenchScheduledRunNextAction) } : {})
    });
    return 0;
  }

  if (nextActionsRequested) {
    process.stdout.write(formatScheduledRunNextActions(storePath, records));
    return 0;
  }

  process.stdout.write([
    `Scheduled benchmark run store: ${storePath}`,
    `Runs: ${records.length}`,
    "",
    ...records.map((record) => {
      const due = record.due ? ` due=${record.dueReason}` : ` not-due=${record.dueReason}`;
      const exit = record.exitCode !== undefined ? ` exit=${record.exitCode}` : "";
      return `- ${record.id}: ${record.status}${due} schedule=${record.scheduleId} preset=${record.presetId} run=${record.runId}${exit}${scheduledRunControllerListSuffix(record)}`;
    })
  ].join("\n") + "\n");
  return 0;
}

function formatScheduledRunNextActions(storePath: string, records: readonly TerminalBenchScheduledRunRecord[]): string {
  return [
    `Scheduled benchmark run next actions: ${storePath}`,
    `Runs: ${records.length}`,
    "",
    ...records.flatMap(formatScheduledRunNextAction)
  ].join("\n") + "\n";
}

function formatScheduledRunNextAction(record: TerminalBenchScheduledRunRecord): readonly string[] {
  const action = jsonStringField(record.controllerSummary, "decisionAction");
  const module = jsonStringField(record.controllerSummary, "selectedTop5Module");
  const decisionCommand = jsonStringField(record.controllerSummary, "decisionCommand");
  const top5NextCommand = jsonStringField(record.controllerSummary, "top5NextCommand");
  const commandLines = [
    decisionCommand !== undefined ? `  Decision command: ${decisionCommand}` : undefined,
    top5NextCommand !== undefined ? `  Top-5 next command: ${top5NextCommand}` : undefined
  ].filter((line): line is string => line !== undefined);
  return [
    `- ${record.id}: ${record.status} schedule=${record.scheduleId} preset=${record.presetId} run=${record.runId}${action !== undefined ? ` controller=${action}` : ""}${module !== undefined ? ` top5=${module}` : ""}`,
    record.scoreLoopPath !== undefined ? `  Score loop: ${record.scoreLoopPath}` : undefined,
    record.top5PriorityPlanPath !== undefined ? `  Top-5 priority plan: ${record.top5PriorityPlanPath}` : undefined,
    ...(commandLines.length > 0 ? commandLines : ["  Next command: unavailable"]),
    ""
  ].filter((line): line is string => line !== undefined);
}

function scheduledRunControllerListSuffix(record: TerminalBenchScheduledRunRecord): string {
  const action = jsonStringField(record.controllerSummary, "decisionAction");
  const module = jsonStringField(record.controllerSummary, "selectedTop5Module");
  return [
    action !== undefined ? ` controller=${action}` : undefined,
    module !== undefined ? ` top5=${module}` : undefined
  ].filter((part): part is string => part !== undefined).join("");
}

function jsonStringField(object: JsonObject | undefined, key: string): string | undefined {
  const value = object?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function writeScheduleRunControllerArtifacts(input: {
  readonly args: readonly string[];
  readonly plan: TerminalBenchScheduledRunPlan;
  readonly evidence: Awaited<ReturnType<typeof importTerminalBenchOfficialRunEvidence>>;
  readonly evidencePath: string;
}): Promise<{
  readonly paths?: {
    readonly officialFailureFeedbackPath?: string;
    readonly attemptFeedbackPath?: string;
    readonly scoreLoopPath?: string;
    readonly top5PriorityPlanPath?: string;
  };
  readonly summary?: JsonObject;
}> {
  const feedbackOut = scheduleRunOfficialFailureFeedbackPath(input.plan, input.args);
  const attemptFeedbackOut = scheduleRunAttemptFeedbackPath(input.plan, input.args);
  const scoreLoopOut = scheduleRunScoreLoopPath(input.plan, input.args);
  const commandPaths = scheduleRunScoreLoopCommandPaths(input.plan, input.args);
  const scoreLoopRequested = hasFlag(input.args, "--score-loop") || scoreLoopOut.explicit;
  const attemptFeedbackRequested = scoreLoopRequested || hasFlag(input.args, "--attempt-feedback") || attemptFeedbackOut.explicit;
  const officialFailureFeedbackRequested = attemptFeedbackRequested || feedbackOut.explicit;
  if (!officialFailureFeedbackRequested) {
    return {};
  }

  const officialFailureFeedback = createTerminalBenchOfficialFailureFeedback({
    evidence: input.evidence,
    evidencePath: input.evidencePath,
    feedbackOut: feedbackOut.path,
    metadata: {
      source: "omega-cli",
      command: "bench schedule-run",
      scheduleId: input.plan.scheduleId,
      runId: input.plan.runId,
      presetId: input.plan.presetId
    }
  });
  await writeJsonFile(feedbackOut.path, terminalBenchOfficialFailureFeedbackToJson(officialFailureFeedback));

  const attemptFeedback = attemptFeedbackRequested
    ? createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [officialFailureFeedback],
      metadata: {
        source: "omega-cli",
        command: "bench schedule-run",
        scheduleId: input.plan.scheduleId,
        runId: input.plan.runId,
        officialFailureFeedbackPath: feedbackOut.path
      }
    })
    : undefined;
  if (attemptFeedback !== undefined) {
    await writeJsonFile(attemptFeedbackOut.path, terminalBenchAttemptStrategyFeedbackToJson(attemptFeedback));
  }

  if (!scoreLoopRequested) {
    return {
      paths: {
        officialFailureFeedbackPath: feedbackOut.path,
        ...(attemptFeedback !== undefined ? { attemptFeedbackPath: attemptFeedbackOut.path } : {})
      }
    };
  }

  const requiredScore = optionalNumber(input.args, "--target-score") ?? optionalNumber(input.args, "--required-score");
  const scoreLoopPresetId = valueAfter(input.args, "--score-loop-preset") ?? "leaderboard-top5";
  const scoreLoopModel = valueAfter(input.args, "--score-loop-model") ?? valueAfter(input.args, "--model") ?? "futureagi/omega-terminal";
  const scoreLoopApiKeyEnv = valueAfter(input.args, "--omega-api-key-env") ?? valueAfter(input.args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
  const envFilePath = benchRunnerEnvFilePath(input.args);
  const omegaCliPath = omegaCliPathFromArgs(input.args);
  const delegatedWorkStorePath = valueAfter(input.args, "--delegated-work-store") ?? valueAfter(input.args, "--store") ?? path.join(input.plan.outputDir, "delegated-work.json");
  const envFileArg = envFilePath !== undefined ? ` --runner-env-file ${shellQuoteCli(envFilePath)}` : "";
  const omegaCliArg = omegaCliPath !== undefined ? ` --omega-cli ${shellQuoteCli(omegaCliPath)}` : "";
  const delegatedStoreArg = ` --delegated-work-store ${shellQuoteCli(delegatedWorkStorePath)}`;
  const followOnStrategyIds = attemptFeedback !== undefined
    ? terminalBenchAttemptStrategyIdsFromFeedback(attemptFeedback)
    : [];
  const followOnAttemptFeedbackHint = attemptFeedback !== undefined
    ? terminalBenchAttemptFeedbackBridgeHint(attemptFeedback)
    : undefined;
  const officialPlanCommand = scheduleRunScoreLoopOfficialPlanCommand({
    plan: input.plan,
    presetId: scoreLoopPresetId,
    runId: commandPaths.officialRunId,
    outputPath: commandPaths.officialOutputDir,
    manifestPath: commandPaths.manifestPath,
    attemptFeedbackPath: attemptFeedbackOut.path,
    strategyIds: followOnStrategyIds,
    ...(followOnAttemptFeedbackHint !== undefined ? { attemptFeedbackHint: followOnAttemptFeedbackHint } : {})
  });
  const scoreLoopPlan = createTerminalBenchScoreLoopPlan({
    officialEvidence: [input.evidence],
    officialFailureFeedbacks: [officialFailureFeedback],
    ...(attemptFeedback !== undefined ? { attemptFeedback } : {}),
    presetId: scoreLoopPresetId,
    metric: valueAfter(input.args, "--score-loop-metric") ?? valueAfter(input.args, "--metric") ?? "pass@5",
    ...(requiredScore !== undefined ? { requiredScore } : {}),
    ...(valueAfter(input.args, "--score-loop-plan-id") !== undefined ? { planId: valueAfter(input.args, "--score-loop-plan-id")! } : { planId: `${safeId(input.plan.runId)}-score-loop` }),
    commands: {
      attemptFeedback: `omega bench attempt-feedback --official-feedback ${shellQuoteCli(feedbackOut.path)} --out ${shellQuoteCli(attemptFeedbackOut.path)} --json`,
      officialPlan: officialPlanCommand,
      officialPreflight: `omega bench official-run --manifest ${shellQuoteCli(commandPaths.manifestPath)} --run-dir ${shellQuoteCli(commandPaths.runDir)} --dry-run --json`,
      officialRunPreview: `omega bench official-run --manifest ${shellQuoteCli(commandPaths.manifestPath)} --run-dir ${shellQuoteCli(commandPaths.runDir)} --dry-run --json`,
      officialRun: `omega bench official-run --manifest ${shellQuoteCli(commandPaths.manifestPath)} --run-dir ${shellQuoteCli(commandPaths.runDir)} --receipt-out ${shellQuoteCli(commandPaths.receiptPath)} --import --evidence-out ${shellQuoteCli(commandPaths.evidencePath)} --feedback-out ${shellQuoteCli(commandPaths.failureFeedbackPath)}${envFileArg} --json`,
      officialImport: `omega bench official-import ${shellQuoteCli(commandPaths.runDir)} --manifest ${shellQuoteCli(commandPaths.manifestPath)} --out ${shellQuoteCli(commandPaths.evidencePath)} --feedback-out ${shellQuoteCli(commandPaths.failureFeedbackPath)} --json`,
      officialGate: `omega bench official-gate ${shellQuoteCli(commandPaths.evidencePath)} --preset ${shellQuoteCli(scoreLoopPresetId)} --out ${shellQuoteCli(commandPaths.gatePath)} --json`,
      dashboard: `omega bench dashboard --official-evidence ${shellQuoteCli(commandPaths.evidencePath)} --gate-result ${shellQuoteCli(commandPaths.gatePath)} --out ${shellQuoteCli(commandPaths.dashboardPath)} --json`,
      scoreLoopRunNext: `omega bench score-loop-next ${shellQuoteCli(scoreLoopOut.path)} --check --json`,
      scoreLoopRunChain: `omega bench score-loop-run-chain ${shellQuoteCli(scoreLoopOut.path)} --out ${shellQuoteCli(commandPaths.runChainReceiptPath)}${envFileArg}${omegaCliArg} --json`,
      scoreLoopCycle: `omega bench score-loop-cycle ${shellQuoteCli(scoreLoopOut.path)} --chain-receipt-out ${shellQuoteCli(commandPaths.runChainReceiptPath)} --next-score-loop-out ${shellQuoteCli(commandPaths.nextScoreLoopPath)} --out ${shellQuoteCli(commandPaths.cyclePlanPath)}${envFileArg}${omegaCliArg} --json`,
      scoreLoopCycleRun: `omega bench score-loop-cycle-run ${shellQuoteCli(scoreLoopOut.path)} --chain-receipt-out ${shellQuoteCli(commandPaths.runChainReceiptPath)} --next-score-loop-out ${shellQuoteCli(commandPaths.nextScoreLoopPath)} --cycle-plan-out ${shellQuoteCli(commandPaths.cyclePlanPath)} --out ${shellQuoteCli(commandPaths.cycleRunReceiptPath)}${envFileArg}${omegaCliArg} --json`,
      scoreLoopDispatch: `omega bench score-loop-dispatch ${shellQuoteCli(scoreLoopOut.path)} --model ${shellQuoteCli(scoreLoopModel)} --api-key-env ${shellQuoteCli(scoreLoopApiKeyEnv)}${delegatedStoreArg} --out ${shellQuoteCli(commandPaths.dispatchPath)} --worker-pool-eval-out ${shellQuoteCli(commandPaths.workerPoolEvalPath)}${envFileArg}${omegaCliArg} --json`
    },
    metadata: {
      source: "omega-cli",
      command: "bench schedule-run",
      scheduleId: input.plan.scheduleId,
      runId: input.plan.runId,
      presetId: input.plan.presetId,
      evidencePath: input.evidencePath,
      officialFailureFeedbackPath: feedbackOut.path,
      attemptFeedbackPath: attemptFeedbackOut.path,
      scoreLoopModel,
      scoreLoopApiKeyEnv,
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
      delegatedWorkStorePath,
      followOnRunId: commandPaths.officialRunId,
      followOnOutputDir: commandPaths.officialOutputDir,
      followOnStrategyIds: [...followOnStrategyIds],
      commandPaths
    }
  });
  await writeJsonFile(scoreLoopOut.path, terminalBenchScoreLoopPlanToJson(scoreLoopPlan));
  const top5PriorityPlan = createTerminalBenchTop5PriorityPlan({
    scoreLoopPlan,
    scoreLoopPath: scoreLoopOut.path,
    ...(valueAfter(input.args, "--top5-priority-plan-id") !== undefined ? { planId: valueAfter(input.args, "--top5-priority-plan-id")! } : { planId: `${safeId(input.plan.runId)}-top5-priority-plan` }),
    metadata: {
      source: "omega-cli",
      command: "bench schedule-run",
      scheduleId: input.plan.scheduleId,
      runId: input.plan.runId,
      presetId: input.plan.presetId,
      scoreLoopPath: scoreLoopOut.path,
      firstMilestone: "terminal-bench-top5-no-ui"
    }
  });
  await writeJsonFile(commandPaths.top5PriorityPlanPath, terminalBenchTop5PriorityPlanToJson(top5PriorityPlan));
  return {
    paths: {
      officialFailureFeedbackPath: feedbackOut.path,
      ...(attemptFeedback !== undefined ? { attemptFeedbackPath: attemptFeedbackOut.path } : {}),
      scoreLoopPath: scoreLoopOut.path,
      top5PriorityPlanPath: commandPaths.top5PriorityPlanPath
    },
    summary: {
      planId: scoreLoopPlan.planId,
      decisionAction: scoreLoopPlan.decision.action,
      latestScore: scoreLoopPlan.scoring.latestScore,
      metricAvailable: scoreLoopPlan.scoring.metricAvailable,
      repairQueueItems: scoreLoopPlan.repairQueue?.length ?? 0,
      ...(scoreLoopPlan.commands.decisionCommand !== undefined ? { decisionCommand: scoreLoopPlan.commands.decisionCommand } : {}),
      top5PriorityPlanId: top5PriorityPlan.planId,
      ...(top5PriorityPlan.selectedPriority !== undefined ? { selectedTop5Module: top5PriorityPlan.selectedPriority.module } : {}),
      ...(top5PriorityPlan.nextCommand !== undefined ? { top5NextCommand: top5PriorityPlan.nextCommand } : {})
    }
  };
}

function scheduleRunOfficialFailureFeedbackPath(
  plan: TerminalBenchScheduledRunPlan,
  args: readonly string[]
): { readonly path: string; readonly explicit: boolean } {
  const explicit = valueAfter(args, "--feedback-out") ?? valueAfter(args, "--failure-feedback-out") ?? valueAfter(args, "--official-failure-feedback-out");
  return {
    path: explicit ?? path.join(plan.outputDir, "official-failure-feedback.json"),
    explicit: explicit !== undefined
  };
}

function scheduleRunAttemptFeedbackPath(
  plan: TerminalBenchScheduledRunPlan,
  args: readonly string[]
): { readonly path: string; readonly explicit: boolean } {
  const explicit = valueAfter(args, "--attempt-feedback-out") ?? valueAfter(args, "--omega-attempt-feedback-out");
  return {
    path: explicit ?? path.join(plan.outputDir, "attempt-feedback.json"),
    explicit: explicit !== undefined
  };
}

function scheduleRunScoreLoopPath(
  plan: TerminalBenchScheduledRunPlan,
  args: readonly string[]
): { readonly path: string; readonly explicit: boolean } {
  const explicit = valueAfter(args, "--score-loop-out");
  return {
    path: explicit ?? path.join(plan.outputDir, "score-loop.json"),
    explicit: explicit !== undefined
  };
}

function scheduleRunScoreLoopCommandPaths(
  plan: TerminalBenchScheduledRunPlan,
  args: readonly string[]
): {
  readonly officialRunId: string;
  readonly officialOutputDir: string;
  readonly manifestPath: string;
  readonly preflightPath: string;
  readonly runDir: string;
  readonly receiptPath: string;
  readonly evidencePath: string;
  readonly failureFeedbackPath: string;
  readonly gatePath: string;
  readonly dashboardPath: string;
  readonly dispatchPath: string;
  readonly workerPoolEvalPath: string;
  readonly runChainReceiptPath: string;
  readonly cyclePlanPath: string;
  readonly cycleRunReceiptPath: string;
  readonly nextScoreLoopPath: string;
  readonly top5PriorityPlanPath: string;
} {
  const officialRunId = valueAfter(args, "--score-loop-next-run-id") ?? `${safeId(plan.runId)}-score-loop-next`;
  const officialOutputDir = valueAfter(args, "--score-loop-official-output-dir") ?? path.join(plan.outputDir, officialRunId);
  return {
    officialRunId,
    officialOutputDir,
    manifestPath: valueAfter(args, "--score-loop-official-manifest-out") ?? path.join(officialOutputDir, "manifest.json"),
    preflightPath: valueAfter(args, "--score-loop-official-preflight-out") ?? path.join(officialOutputDir, "official-preflight.json"),
    runDir: valueAfter(args, "--score-loop-official-run-dir") ?? path.join(officialOutputDir, "run"),
    receiptPath: valueAfter(args, "--score-loop-official-receipt-out") ?? path.join(officialOutputDir, "official-run-receipt.json"),
    evidencePath: valueAfter(args, "--score-loop-official-evidence-out") ?? path.join(officialOutputDir, "official-evidence.json"),
    failureFeedbackPath: valueAfter(args, "--score-loop-official-feedback-out") ?? path.join(officialOutputDir, "official-failure-feedback.json"),
    gatePath: valueAfter(args, "--score-loop-official-gate-out") ?? path.join(officialOutputDir, "official-gate.json"),
    dashboardPath: valueAfter(args, "--score-loop-dashboard-out") ?? path.join(officialOutputDir, "dashboard.json"),
    dispatchPath: valueAfter(args, "--score-loop-dispatch-out") ?? path.join(plan.outputDir, "score-loop-dispatch.json"),
    workerPoolEvalPath: valueAfter(args, "--worker-pool-eval-out") ?? path.join(plan.outputDir, "score-loop-worker-pool.eval.json"),
    runChainReceiptPath: valueAfter(args, "--score-loop-run-chain-receipt-out") ?? path.join(plan.outputDir, "score-loop-run-chain.receipt.json"),
    cyclePlanPath: valueAfter(args, "--score-loop-cycle-out") ?? path.join(plan.outputDir, "score-loop-cycle.json"),
    cycleRunReceiptPath: valueAfter(args, "--score-loop-cycle-run-receipt-out") ?? path.join(plan.outputDir, "score-loop-cycle-run.receipt.json"),
    nextScoreLoopPath: valueAfter(args, "--next-score-loop-out") ?? path.join(plan.outputDir, "next-score-loop.json"),
    top5PriorityPlanPath: valueAfter(args, "--top5-priority-plan-out")
      ?? valueAfter(args, "--benchmark-top5-priority-plan-out")
      ?? valueAfter(args, "--priority-plan-out")
      ?? path.join(plan.outputDir, "top5-priority-plan.json")
  };
}

function scheduleRunScoreLoopOfficialPlanCommand(input: {
  readonly plan: TerminalBenchScheduledRunPlan;
  readonly presetId: string;
  readonly runId: string;
  readonly outputPath: string;
  readonly manifestPath: string;
  readonly attemptFeedbackPath: string;
  readonly strategyIds: readonly string[];
  readonly attemptFeedbackHint?: string;
}): string {
  let args = [...input.plan.commands.writeManifest];
  args = upsertCliValueArg(args, "--preset", input.presetId);
  args = upsertCliValueArg(args, "--run-id", input.runId);
  args = upsertCliValueArg(args, "--output-path", input.outputPath);
  args = upsertCliValueArg(args, "--out", input.manifestPath);
  args = upsertCliValueArg(args, "--omega-attempt-feedback", input.attemptFeedbackPath);
  if (scheduleRunManifestSupportsOmegaStrategyKwarg(input.plan)) {
    args = retargetOmegaAttemptStrategyKwarg(args, input.strategyIds);
    args = retargetOmegaAttemptFeedbackHintKwarg(args, input.attemptFeedbackHint);
  }
  args = ensureCliFlag(args, "--json");
  return commandFromCliArgs(args);
}

function scheduleRunManifestSupportsOmegaStrategyKwarg(plan: TerminalBenchScheduledRunPlan): boolean {
  return (plan.manifest.agentImportPath?.includes("omega_tb_agent") ?? false) ||
    (plan.manifest.agentKwargs ?? []).some((entry) => entry.startsWith("omega_")) ||
    cliArgsContainOmegaBridgeAgent(plan.manifest.args) ||
    cliArgsContainOmegaBridgeAgent(plan.manifest.command) ||
    cliArgsContainOmegaBridgeAgent(plan.commands.writeManifest);
}

function cliArgsContainOmegaBridgeAgent(args: readonly string[]): boolean {
  for (let index = 0; index < args.length - 1; index += 1) {
    const arg = args[index]!;
    const value = args[index + 1]!;
    if (arg === "--agent-import-path" && value.includes("omega_tb_agent")) {
      return true;
    }
    if (arg === "--agent-kwarg" && value.startsWith("omega_")) {
      return true;
    }
    if (arg === "--agent-env" && value.startsWith("OMEGA_TB_")) {
      return true;
    }
  }
  return false;
}

function retargetOmegaAttemptStrategyKwarg(args: readonly string[], strategyIds: readonly string[]): string[] {
  if (strategyIds.length === 0) {
    return [...args];
  }
  const next: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const value = args[index + 1];
    if (
      arg === "--agent-kwarg" &&
      typeof value === "string" &&
      value.startsWith("omega_attempt_strategies=")
    ) {
      index += 1;
      continue;
    }
    next.push(arg);
  }
  return insertCliValueArgBeforeJson(next, "--agent-kwarg", `omega_attempt_strategies=${strategyIds.join(",")}`);
}

function retargetOmegaAttemptFeedbackHintKwarg(args: readonly string[], hint: string | undefined): string[] {
  const next: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const value = args[index + 1];
    if (
      arg === "--agent-kwarg" &&
      typeof value === "string" &&
      value.startsWith("omega_attempt_feedback_hint=")
    ) {
      index += 1;
      continue;
    }
    next.push(arg);
  }
  return hint === undefined ? next : insertCliValueArgBeforeJson(next, "--agent-kwarg", `omega_attempt_feedback_hint=${hint}`);
}

function upsertCliValueArg(args: readonly string[], flag: string, value: string): string[] {
  const next = [...args];
  const index = next.indexOf(flag);
  if (index >= 0 && next[index + 1] !== undefined) {
    next[index + 1] = value;
    return next;
  }
  return insertCliValueArgBeforeJson(next, flag, value);
}

function insertCliValueArgBeforeJson(args: readonly string[], flag: string, value: string): string[] {
  const next = [...args];
  const jsonIndex = next.indexOf("--json");
  const insertAt = jsonIndex >= 0 ? jsonIndex : next.length;
  next.splice(insertAt, 0, flag, value);
  return next;
}

function ensureCliFlag(args: readonly string[], flag: string): string[] {
  return args.includes(flag) ? [...args] : [...args, flag];
}

function commandFromCliArgs(args: readonly string[]): string {
  return args.map(shellQuoteCli).join(" ");
}

async function terminalBenchSchedulePlanOptionsWithStoredLastRun(
  args: string[],
  store: TerminalBenchScheduledRunRecordStore,
  command: BenchScheduleUsageCommand
): Promise<TerminalBenchScheduledRunPlanOptions> {
  if (valueAfter(args, "--last-run-at") !== undefined) {
    return terminalBenchSchedulePlanOptionsFromArgs(args, undefined, command);
  }
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--id");
  if (scheduleId === undefined) {
    return terminalBenchSchedulePlanOptionsFromArgs(args, undefined, command);
  }
  const latestCompleted = await store.latest({ scheduleId, status: "completed" });
  return terminalBenchSchedulePlanOptionsFromArgs(args, latestCompleted?.endedAt ?? latestCompleted?.startedAt ?? latestCompleted?.generatedAt, command);
}

/** The bench subcommand whose usage line a missing --schedule-id/--preset error must name. */
type BenchScheduleUsageCommand = "schedule-plan" | "schedule-preflight" | "schedule-run";

function terminalBenchSchedulePlanOptionsFromArgs(
  args: string[],
  inferredLastRunAt?: string,
  command: BenchScheduleUsageCommand = "schedule-plan"
): TerminalBenchScheduledRunPlanOptions {
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--id");
  const presetId = valueAfter(args, "--preset");
  if (scheduleId === undefined || presetId === undefined) {
    throw new Error(`Usage: omega bench ${command} --schedule-id <id> --preset <presetId> --agent <name> --model <model> [--last-run-at iso] [--json]`);
  }

  const intervalMs = positiveIntValue(args, "--interval-ms");
  const cadence = terminalBenchScheduleCadenceFromArg(valueAfter(args, "--cadence"));
  const explicitLastRunAt = valueAfter(args, "--last-run-at");
  const metadata = metadataFromCliArgs(args);
  const officialRun = terminalBenchOfficialRunOptionsFromArgs(args);
  return {
    scheduleId,
    presetId,
    ...(cadence !== undefined ? { cadence } : {}),
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(explicitLastRunAt !== undefined || inferredLastRunAt !== undefined ? { lastRunAt: explicitLastRunAt ?? inferredLastRunAt! } : {}),
    ...(valueAfter(args, "--output-dir") !== undefined ? { outputDir: valueAfter(args, "--output-dir")! } : {}),
    ...(valueAfter(args, "--agent") !== undefined ? { agent: valueAfter(args, "--agent")! } : {}),
    ...(valueAfter(args, "--agent-import-path") !== undefined ? { agentImportPath: valueAfter(args, "--agent-import-path")! } : {}),
    ...(valueAfter(args, "--model") !== undefined ? { model: valueAfter(args, "--model")! } : {}),
    ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
    force: hasFlag(args, "--force"),
    ...(valueAfter(args, "--run-id") !== undefined ? { runId: valueAfter(args, "--run-id")! } : {}),
    officialRun,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

export function scheduledRunRecordStatusFromArg(value: string): TerminalBenchScheduledRunRecordStatus {
  if (value === "skipped" || value === "planned" || value === "started" || value === "completed" || value === "failed") {
    return value;
  }
  throw new Error(`Unsupported scheduled benchmark run status: ${value}`);
}

function terminalBenchScheduleCadenceFromArg(value: string | undefined): TerminalBenchScheduleCadence | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "manual" || value === "interval" || value === "hourly" || value === "daily" || value === "weekly" || value === "release") {
    return value;
  }
  throw new Error(`Unsupported benchmark schedule cadence: ${value}`);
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

function spawnInherited(command: string, args: readonly string[], env?: Record<string, string>): Promise<number> {
  // The scheduled run hands the env file's and the runner env's credentials to
  // a third-party harness whose output can land in scheduler or CI logs, so its stdout and stderr are piped through
  // the CLI's masking (masked-child-output.ts), with the values injected into its environment masked as well as this
  // process's own; stdin stays inherited, and the exit code resolves as before (1 when ended by a signal).
  return spawnWithMaskedOutput(command, args, env);
  // (The child's colours and progress redraws may change now that it does not write to a terminal: accepted cost.)
  // See masked-child-output.ts for what is masked and when held text is written.
  // spawnInherited keeps its name and signature for its caller at :244.
}

function commandAvailable(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-lc", `command -v ${shellQuoteCli(command)} >/dev/null 2>&1`], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

function commandSucceeds(command: string, args: readonly string[], timeoutMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(command, [...args], { stdio: "ignore" });
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill("SIGTERM");
      resolve(false);
    }, timeoutMs);
    child.on("error", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

function commandOutputFirstLine(command: string, args: readonly string[], timeoutMs = 5_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    const finish = (value: string | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(undefined);
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", () => finish(undefined));
    child.on("close", (code) => {
      const firstLine = output.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
      finish(code === 0 ? firstLine : undefined);
    });
  });
}

async function checkDirectoryFresh(directoryPath: string): Promise<boolean> {
  try {
    const entries = await readdir(path.resolve(directoryPath));
    return entries.length === 0;
  } catch (error) {
    return isMissingFileError(error);
  }
}

async function checkDirectoryWritable(directoryPath: string): Promise<boolean> {
  const absoluteDir = path.resolve(directoryPath);
  const probeDir = await nearestExistingDirectory(absoluteDir);
  if (probeDir === undefined) {
    return false;
  }
  const probePath = path.join(probeDir, `.omega-preflight-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(probePath, "ok", "utf8");
    await rm(probePath, { force: true });
    return true;
  } catch {
    await rm(probePath, { force: true });
    return false;
  }
}

async function nearestExistingDirectory(directoryPath: string): Promise<string | undefined> {
  let current = path.resolve(directoryPath);
  for (;;) {
    try {
      const stats = await stat(current);
      return stats.isDirectory() ? current : undefined;
    } catch (error) {
      if (!isMissingFileError(error)) {
        return undefined;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return undefined;
      }
      current = parent;
    }
  }
}

function officialRunDirFromScheduleManifest(plan: TerminalBenchScheduledRunPlan): string {
  const runName = plan.manifest.runner === "harbor" ? plan.manifest.jobName ?? plan.manifest.runId : plan.manifest.runId;
  if (runName === undefined) {
    return path.resolve(plan.paths.runDir);
  }
  return path.resolve(plan.manifest.outputPath ?? plan.outputDir, runName);
}

function runnerExecutionEnv(
  fileEnv: Readonly<Record<string, string>>,
  runnerEnv: Record<string, string> | undefined
): Record<string, string> | undefined {
  const merged = {
    ...fileEnv,
    ...(runnerEnv ?? {})
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

async function loadRunnerEnvFileForPreflight(filePath: string | undefined): Promise<{
  readonly env: Record<string, string>;
  readonly loaded?: boolean;
  readonly keys: readonly string[];
  readonly error?: string;
}> {
  if (filePath === undefined) {
    return { env: {}, keys: [] };
  }
  try {
    const env = await loadEnvFile(filePath);
    return {
      env,
      loaded: true,
      keys: envKeys(env)
    };
  } catch (error) {
    return {
      env: {},
      loaded: false,
      keys: [],
      error: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))
    };
  }
}

function modelCredentialAvailabilityForPreflight(
  plan: TerminalBenchScheduledRunPlan,
  fileEnv: Readonly<Record<string, string>>,
  runnerEnv: Readonly<Record<string, string>> | undefined
): TerminalBenchScheduledRunPreflightModelCredential | undefined {
  const envKey = omegaApiKeyEnvFromScheduleManifest(plan.manifest);
  if (envKey === undefined) {
    return undefined;
  }
  const availability = credentialEnvAvailability(envKey, fileEnv, runnerEnv);
  return {
    envKey,
    available: availability.available,
    ...(availability.source !== undefined ? { source: availability.source } : {})
  };
}

async function omegaBridgeBuildAvailabilityForPreflight(
  plan: TerminalBenchScheduledRunPlan
): Promise<TerminalBenchScheduledRunPreflightOmegaBridgeBuild | undefined> {
  if (!scheduleRunManifestSupportsOmegaStrategyKwarg(plan)) {
    return undefined;
  }
  const bridgePath = path.resolve("examples/omega-tb-bridge.mjs");
  const benchDistIndexPath = path.resolve("packages/bench/dist/index.js");
  const benchDistAssetPreflightPath = path.resolve("packages/bench/dist/bridge-asset-preflight.js");
  const [bridgeText, indexText, assetPreflightText] = await Promise.all([
    readOptionalText(bridgePath),
    readOptionalText(benchDistIndexPath),
    readOptionalText(benchDistAssetPreflightPath)
  ]);
  const missingFiles: string[] = [];
  if (bridgeText === undefined) {
    missingFiles.push("examples/omega-tb-bridge.mjs");
  }
  if (indexText === undefined) {
    missingFiles.push("packages/bench/dist/index.js");
  }
  if (assetPreflightText === undefined) {
    missingFiles.push("packages/bench/dist/bridge-asset-preflight.js");
  }
  const missingExports = [
    ...(indexText !== undefined && !indexText.includes("./bridge-asset-preflight.js")
      ? ["bridge-asset-preflight.js"]
      : []),
    ...(assetPreflightText !== undefined
      ? OMEGA_BRIDGE_BUILD_REQUIRED_EXPORTS.filter((name) => !assetPreflightText.includes(name))
      : [...OMEGA_BRIDGE_BUILD_REQUIRED_EXPORTS])
  ];
  const ready = missingFiles.length === 0 && missingExports.length === 0;
  return {
    checked: true,
    ready,
    bridgePath,
    benchDistIndexPath,
    benchDistAssetPreflightPath,
    ...(missingExports.length > 0 ? { missingExports } : {}),
    ...(missingFiles.length > 0 ? { error: `missing file(s): ${missingFiles.join(", ")}` } : {})
  };
}

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

function credentialEnvAvailability(
  envKey: string,
  fileEnv: Readonly<Record<string, string>>,
  runnerEnv: Readonly<Record<string, string>> | undefined
): {
  readonly available: boolean;
  readonly source?: TerminalBenchScheduledRunPreflightCredentialSource;
} {
  if (hasOwnEnvKey(runnerEnv, envKey)) {
    return credentialSourceFromValue(runnerEnv[envKey], "runner-env");
  }
  if (hasOwnEnvKey(fileEnv, envKey)) {
    return credentialSourceFromValue(fileEnv[envKey], "runner-env-file");
  }
  if (hasOwnEnvKey(process.env, envKey)) {
    return credentialSourceFromValue(process.env[envKey], "host-env");
  }
  return { available: false };
}

function credentialSourceFromValue(
  value: string | undefined,
  source: TerminalBenchScheduledRunPreflightCredentialSource
): {
  readonly available: boolean;
  readonly source?: TerminalBenchScheduledRunPreflightCredentialSource;
} {
  return value !== undefined && value.trim().length > 0
    ? { available: true, source }
    : { available: false };
}

function omegaApiKeyEnvFromScheduleManifest(manifest: TerminalBenchOfficialRunManifest): string | undefined {
  const kwargValue = agentKwargValue(manifest.agentKwargs, "omega_api_key_env")
    ?? agentKwargValueFromArgs(manifest.args, "omega_api_key_env")
    ?? agentKwargValueFromArgs(manifest.command, "omega_api_key_env");
  if (kwargValue !== undefined) {
    return kwargValue;
  }
  return agentEnvValue(manifest.agentEnv, "OMEGA_TB_API_KEY_ENV")
    ?? agentEnvValueFromArgs(manifest.args, "OMEGA_TB_API_KEY_ENV")
    ?? agentEnvValueFromArgs(manifest.command, "OMEGA_TB_API_KEY_ENV");
}

function agentKwargValue(entries: readonly string[] | undefined, key: string): string | undefined {
  const prefix = `${key}=`;
  const entry = entries?.find((candidate) => candidate.startsWith(prefix));
  return entry !== undefined ? normalizeEnvKey(entry.slice(prefix.length)) : undefined;
}

function agentKwargValueFromArgs(args: readonly string[], key: string): string | undefined {
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === "--agent-kwarg") {
      const value = agentKwargValue([args[index + 1]!], key);
      if (value !== undefined) {
        return value;
      }
      index += 1;
    }
  }
  return undefined;
}

function agentEnvValue(entries: readonly string[] | undefined, key: string): string | undefined {
  const prefix = `${key}=`;
  const entry = entries?.find((candidate) => candidate.startsWith(prefix));
  return entry !== undefined ? normalizeEnvKey(entry.slice(prefix.length)) : undefined;
}

function agentEnvValueFromArgs(args: readonly string[], key: string): string | undefined {
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === "--agent-env") {
      const value = agentEnvValue([args[index + 1]!], key);
      if (value !== undefined) {
        return value;
      }
      index += 1;
    }
  }
  return undefined;
}

function normalizeEnvKey(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function hasOwnEnvKey(env: Readonly<Record<string, string | undefined>> | undefined, key: string): env is Readonly<Record<string, string | undefined>> {
  return env !== undefined && Object.prototype.hasOwnProperty.call(env, key);
}

function positiveIntValue(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected positive integer for ${flag}: ${value}`);
  }
  return parsed;
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalNumber(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value for ${flag}: ${value}`);
  }
  return parsed;
}

function optionalPositiveInt<T extends string>(args: readonly string[], flag: string, key: T): Record<T, number> | Record<string, never> {
  const parsed = optionalInt(args, flag);
  return parsed && parsed > 0 ? { [key]: parsed } as Record<T, number> : {};
}

function safeId(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : "scheduled-run";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function benchRunnerEnvFilePath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--runner-env-file") ?? valueAfter(args, "--env-file");
}

function omegaCliPathFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--omega-cli");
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

function harborRepairProofPathsFromArgs(args: readonly string[]): string[] {
  return [
    ...valuesAfter(args, "--harbor-repair-proof"),
    ...valuesAfter(args, "--repair-proof")
  ];
}

async function loadHarborRepairProofs(paths: readonly string[]): Promise<TerminalBenchHarborRepairProof[]> {
  return Promise.all(paths.map(async (filePath) =>
    parseTerminalBenchHarborRepairProof(JSON.parse(await readFile(filePath, "utf8")) as unknown, filePath)
  ));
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

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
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
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { spawnWithMaskedOutput } from "./masked-child-output.js";

// Known issue #80: a gate's --out eval result is release evidence (omega release create --eval-result), so it
// records a sha256 digest of its content. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";
import { verdictCode } from "./telemetry/exit-reason.js";
