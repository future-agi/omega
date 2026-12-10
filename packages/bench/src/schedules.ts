import path from "node:path";
import { OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL, createId, nowIso, omegaDurableTaskScheduleDueState, type JsonObject } from "@omega/core";
import { createTerminalBenchOfficialRunManifestForPolicyPreset, getTerminalBenchPolicyPreset } from "./policy-presets.js";
import type {
  TerminalBenchOfficialRunManifest,
  TerminalBenchSchedule,
  TerminalBenchScheduleCadence,
  TerminalBenchScheduledRunPreflightCredentialSource,
  TerminalBenchScheduledRunDueState,
  TerminalBenchScheduledRunPlan,
  TerminalBenchScheduledRunPlanOptions,
  TerminalBenchScheduledRunPreflight,
  TerminalBenchScheduledRunPreflightCheck,
  TerminalBenchScheduledRunPreflightOmegaBridgeBuild,
  TerminalBenchScheduledRunPreflightOptions,
  TerminalBenchSubmissionPackageFinding
} from "./types.js";

const defaultOutputDir = ".omega/bench-runs";

export function createTerminalBenchScheduledRunPlan(options: TerminalBenchScheduledRunPlanOptions): TerminalBenchScheduledRunPlan {
  const schedule = normalizeSchedule(options);
  const generatedAt = options.now ?? nowIso();
  const dueState = terminalBenchScheduleDueState(schedule, generatedAt, options.force === true);
  const officialRun = options.officialRun ?? {};
  const runId = options.runId ?? officialRun.runId ?? `${schedule.id}-${timestampSlug(generatedAt)}`;
  const outputDir = path.posix.join(normalizeCliPath(schedule.outputDir ?? defaultOutputDir), runId);
  const paths = {
    runDir: outputDir,
    planPath: path.posix.join(outputDir, "schedule-plan.json"),
    manifestPath: path.posix.join(outputDir, "manifest.json"),
    receiptPath: path.posix.join(outputDir, "execution-receipt.json"),
    evidencePath: path.posix.join(outputDir, "evidence.json"),
    evalResultPath: path.posix.join(outputDir, "eval-result.json"),
    dashboardPath: path.posix.join(outputDir, "dashboard.json")
  };
  const preset = getTerminalBenchPolicyPreset(schedule.presetId);
  const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset(schedule.presetId, {
    ...officialRun,
    ...(schedule.agent !== undefined ? { agent: schedule.agent } : {}),
    ...(schedule.agentImportPath !== undefined ? { agentImportPath: schedule.agentImportPath } : {}),
    ...(schedule.model !== undefined ? { model: schedule.model } : {}),
    runId,
    outputPath: outputDir
  });
  const officialRunDir = officialRunDirForScheduleManifest(manifest, outputDir);

  return {
    id: createId("tb_schedule_plan"),
    scheduleId: schedule.id,
    presetId: preset.id,
    generatedAt,
    dueState,
    due: dueState.due,
    dueReason: dueState.reason,
    ...(dueState.nextRunAt !== undefined ? { nextDueAt: dueState.nextRunAt } : {}),
    runId,
    outputDir,
    paths,
    manifestPath: paths.manifestPath,
    receiptPath: paths.receiptPath,
    evidencePath: paths.evidencePath,
    evalResultPath: paths.evalResultPath,
    dashboardPath: paths.dashboardPath,
    manifest,
    commands: {
      writeManifest: officialPlanCommand(manifest, preset.id, paths.manifestPath),
      dryRun: ["omega", "bench", "official-run", "--manifest", paths.manifestPath, "--dry-run", "--json"],
      runAndImport: ["omega", "bench", "official-run", "--manifest", paths.manifestPath, "--import", "--run-dir", officialRunDir, "--evidence-out", paths.evidencePath, "--receipt-out", paths.receiptPath, "--json"],
      officialRun: ["omega", "bench", "official-run", "--manifest", paths.manifestPath, "--receipt-out", paths.receiptPath, "--json"],
      officialImport: ["omega", "bench", "official-import", officialRunDir, "--manifest", paths.manifestPath, "--out", paths.evidencePath, "--json"],
      officialGate: ["omega", "bench", "official-gate", paths.evidencePath, "--preset", preset.id, "--out", paths.evalResultPath, "--json"],
      gate: ["omega", "bench", "official-gate", paths.evidencePath, "--preset", preset.id, "--out", paths.evalResultPath, "--json"],
      dashboard: ["omega", "bench", "dashboard", "--official-evidence", paths.evidencePath, "--eval-result", paths.evalResultPath, "--out", paths.dashboardPath, "--json"]
    },
    releaseGateRecommended: preset.releaseGateRecommended,
    ...metadataField(schedule, options.metadata)
  };
}

export function planTerminalBenchScheduledRun(options: TerminalBenchScheduledRunPlanOptions): TerminalBenchScheduledRunPlan {
  return createTerminalBenchScheduledRunPlan(options);
}

export function terminalBenchScheduledRunPlanToJson(plan: TerminalBenchScheduledRunPlan): JsonObject {
  return JSON.parse(JSON.stringify(plan)) as JsonObject;
}

export function createTerminalBenchScheduledRunPreflight(
  options: TerminalBenchScheduledRunPreflightOptions
): TerminalBenchScheduledRunPreflight {
  const createdAt = nowIso();
  const plan = options.plan;
  const preset = getTerminalBenchPolicyPreset(plan.presetId);
  const allowedRunKinds = options.allowedRunKinds ?? preset.officialGate.allowedRunKinds ?? [];
  const requireLeaderboard = preset.officialGate.requireLeaderboardCompatible === true;
  const expectedDataset = typeof preset.officialRun.dataset === "string" ? preset.officialRun.dataset : undefined;
  const datasetMatchesPolicy = expectedDataset !== undefined ? plan.manifest.dataset === expectedDataset : plan.manifest.integrity.datasetPinned;
  const actualDataset = plan.manifest.dataset ?? plan.manifest.datasetPath ?? "unknown";
  const runnerEvidence = options.runnerVersion !== undefined
    ? `${plan.manifest.executable} ${options.runnerVersion}`
    : plan.manifest.executable;
  const dockerAvailabilityMessage = options.dockerVersion !== undefined
    ? `Docker executable docker ${options.dockerVersion} is available.`
    : "Docker executable is available.";
  const requiredModelCredentialEnvKey = normalizeCredentialEnvKey(options.modelCredential?.envKey)
    ?? omegaApiKeyEnvFromManifest(plan.manifest);
  const modelCredential = requiredModelCredentialEnvKey !== undefined
    ? {
      envKey: requiredModelCredentialEnvKey,
      ...(options.modelCredential?.available !== undefined ? { available: options.modelCredential.available } : {}),
      ...(options.modelCredential?.source !== undefined ? { source: options.modelCredential.source } : {})
    }
    : undefined;
  const checks: TerminalBenchScheduledRunPreflightCheck[] = [
    preflightCheck({
      id: "due",
      passed: plan.due,
      warning: options.allowNotDue === true,
      message: plan.due
        ? `Schedule is due because ${plan.dueReason}.`
        : `Schedule is not due because ${plan.dueReason}.`,
      remediation: "Use --force or wait until the schedule is due before executing a scheduled benchmark run.",
      evidenceRef: plan.scheduleId
    }),
    preflightCheck({
      id: "official_harness",
      passed: plan.manifest.integrity.usesOfficialHarness,
      message: "Official benchmark harness manifest is present.",
      remediation: "Regenerate the scheduled run plan from an official benchmark policy preset.",
      evidenceRef: plan.manifest.id
    }),
    preflightCheck({
      id: "harness_provenance",
      passed: options.harnessProvenanceVerified === true,
      warning: !requireLeaderboard,
      message: options.harnessProvenanceVerified === true
        ? "Runner harness provenance has been verified."
        : "Runner harness provenance has not been cryptographically verified.",
      remediation: "Verify the runner package or source revision before treating this preflight as release-grade evidence.",
      evidenceRef: plan.manifest.integrity.sourceReference
    }),
    preflightCheck({
      id: "run_kind",
      passed: plan.manifest.integrity.runKind !== undefined && allowedRunKinds.includes(plan.manifest.integrity.runKind),
      message: `Run kind ${plan.manifest.integrity.runKind ?? "unknown"} is allowed for preset ${plan.presetId}.`,
      remediation: "Use a policy preset and task filters that produce an allowed official run kind.",
      evidenceRef: plan.manifest.id
    }),
    preflightCheck({
      id: "dataset_pinned",
      passed: preset.officialGate.requireDatasetPinned === true ? plan.manifest.integrity.datasetPinned : true,
      message: plan.manifest.integrity.datasetPinned ? "Dataset is pinned." : "Dataset is not pinned.",
      remediation: "Use a pinned benchmark dataset such as terminal-bench@2.0.",
      evidenceRef: plan.manifest.id
    }),
    preflightCheck({
      id: "dataset_policy",
      passed: preset.officialGate.requireDatasetPinned === true ? datasetMatchesPolicy : true,
      message: expectedDataset !== undefined && datasetMatchesPolicy
        ? `Dataset matches preset expectation ${expectedDataset}.`
        : expectedDataset !== undefined
          ? `Dataset ${actualDataset} does not match preset expectation ${expectedDataset}.`
          : "Dataset policy does not require an exact dataset id.",
      remediation: "Regenerate the scheduled run plan from the policy preset or verify the exact dataset revision before running.",
      evidenceRef: plan.manifest.dataset ?? plan.manifest.id
    }),
    preflightCheck({
      id: "dataset_revision",
      passed: options.datasetRevisionVerified === true,
      warning: !requireLeaderboard,
      message: options.datasetRevisionVerified === true
        ? "Dataset revision or digest has been verified."
        : "Dataset revision or digest has not been independently verified.",
      remediation: "Verify the exact dataset revision or digest before treating this preflight as release-grade evidence.",
      evidenceRef: plan.manifest.dataset ?? plan.manifest.datasetPath ?? plan.manifest.id
    }),
    preflightCheck({
      id: "leaderboard_compatible",
      passed: requireLeaderboard ? plan.manifest.integrity.leaderboardCompatible : true,
      message: plan.manifest.integrity.leaderboardCompatible ? "Manifest is leaderboard-compatible." : "Manifest is not leaderboard-compatible.",
      remediation: "Use the strict full-run preset without task filters, custom datasets, or timeout/resource overrides.",
      evidenceRef: plan.manifest.id
    }),
    preflightAvailabilityCheck(
      "runner_executable",
      options.executableAvailable,
      `Runner executable ${runnerEvidence} is available.`,
      `Runner executable ${plan.manifest.executable} is not available.`,
      `Runner executable ${plan.manifest.executable} availability was not checked.`,
      `Install or expose ${plan.manifest.executable} on PATH before executing the scheduled run.`,
      plan.manifest.executable
    ),
    ...optionalPreflightCheck(
      options.runnerEnvFile !== undefined
        ? preflightRunnerEnvFileCheck(options.runnerEnvFile)
        : undefined
    ),
    ...optionalPreflightCheck(
      modelCredential !== undefined
        ? preflightModelCredentialCheck(modelCredential)
        : undefined
    ),
    ...optionalPreflightCheck(
      options.omegaBridgeBuild !== undefined
        ? preflightOmegaBridgeBuildCheck(options.omegaBridgeBuild)
        : undefined
    ),
    preflightAvailabilityCheck(
      "docker",
      options.dockerAvailable,
      dockerAvailabilityMessage,
      "Docker executable is not available.",
      "Docker executable availability was not checked.",
      "Install/start Docker before executing official benchmark tasks.",
      "docker"
    ),
    preflightAvailabilityCheck(
      "docker_daemon",
      options.dockerDaemonAvailable,
      "Docker daemon is reachable.",
      "Docker daemon is not reachable.",
      "Docker daemon reachability was not checked.",
      "Start Docker and verify the daemon before executing official benchmark tasks.",
      "docker"
    ),
    preflightAvailabilityCheck(
      "output_directory",
      options.outputDirectoryWritable,
      `Output directory ${plan.outputDir} is writable.`,
      `Output directory ${plan.outputDir} is not writable.`,
      `Output directory ${plan.outputDir} writability was not checked.`,
      "Create the output directory or adjust permissions before executing the scheduled run.",
      plan.outputDir
    ),
    preflightCheck({
      id: "output_directory_fresh",
      passed: options.outputDirectoryFresh === true,
      warning: options.allowExistingOutputDir === true,
      message: options.outputDirectoryFresh === true
        ? `Output directory ${plan.outputDir} has no prior run artifacts.`
        : options.allowExistingOutputDir === true
          ? options.outputDirectoryFresh === undefined
            ? `Output directory ${plan.outputDir} freshness was not checked; existing output directory was allowed.`
            : `Output directory ${plan.outputDir} may contain prior run artifacts; existing output directory was allowed.`
          : options.outputDirectoryFresh === undefined
            ? `Output directory ${plan.outputDir} freshness was not checked.`
            : `Output directory ${plan.outputDir} contains prior run artifacts.`,
      remediation: "Use a fresh run id or clear the scheduled run output directory before executing.",
      evidenceRef: plan.outputDir
    })
  ];
  const findings = checks.flatMap(preflightFinding);
  const allowNotDue = options.allowNotDue === true;
  const runnerEnvFileReady = options.runnerEnvFile === undefined || options.runnerEnvFile.loaded === true;
  const modelCredentialReady = modelCredential === undefined || modelCredential.available === true;
  const omegaBridgeBuildReady = options.omegaBridgeBuild === undefined || options.omegaBridgeBuild.ready === true;
  const status = findings.some((finding) => finding.severity === "critical")
    ? "blocked"
    : findings.some((finding) => finding.severity === "warning")
      ? "warning"
      : "ready";
  const leaderboardEligible =
    status === "ready" &&
    plan.manifest.integrity.leaderboardCompatible === true &&
    !allowNotDue &&
    options.harnessProvenanceVerified === true &&
    datasetMatchesPolicy &&
    options.datasetRevisionVerified === true &&
    options.executableAvailable === true &&
    runnerEnvFileReady &&
    modelCredentialReady &&
    omegaBridgeBuildReady &&
    options.dockerAvailable === true &&
    options.dockerDaemonAvailable === true &&
    options.outputDirectoryWritable === true &&
    options.outputDirectoryFresh === true;
  return {
    id: createId("tb_schedule_preflight"),
    createdAt,
    planId: plan.id,
    scheduleId: plan.scheduleId,
    presetId: plan.presetId,
    runId: plan.runId,
    status,
    due: plan.due,
    dueReason: plan.dueState.reason,
    allowNotDue,
    leaderboardEligible,
    command: plan.manifest.command,
    outputDir: plan.outputDir,
    checks,
    findings,
    ...(plan.metadata !== undefined || options.metadata !== undefined
      ? { metadata: { ...(plan.metadata ?? {}), ...(options.metadata ?? {}) } }
      : {})
  };
}

export function terminalBenchScheduledRunPreflightToJson(preflight: TerminalBenchScheduledRunPreflight): JsonObject {
  return JSON.parse(JSON.stringify(preflight)) as JsonObject;
}

export function summarizeTerminalBenchScheduledRunPreflight(preflight: TerminalBenchScheduledRunPreflight): JsonObject {
  return {
    id: preflight.id,
    planId: preflight.planId,
    scheduleId: preflight.scheduleId,
    presetId: preflight.presetId,
    runId: preflight.runId,
    status: preflight.status,
    due: preflight.due,
    dueReason: preflight.dueReason,
    allowNotDue: preflight.allowNotDue,
    leaderboardEligible: preflight.leaderboardEligible,
    checks: preflight.checks.map((check) => ({
      id: check.id,
      status: check.status,
      message: check.message,
      ...(check.remediation !== undefined ? { remediation: check.remediation } : {})
    })),
    findings: preflight.findings.map((finding) => ({
      severity: finding.severity,
      message: finding.message,
      remediation: finding.remediation
    }))
  };
}

export function formatTerminalBenchScheduledRunPlan(plan: TerminalBenchScheduledRunPlan): string {
  return [
    `Benchmark schedule plan: ${plan.id}`,
    `Schedule: ${plan.scheduleId}`,
    `Preset: ${plan.presetId}`,
    `Due: ${plan.due ? "yes" : "no"} (${plan.dueReason})`,
    plan.nextDueAt !== undefined ? `Next due: ${plan.nextDueAt}` : undefined,
    plan.dueState.intervalMs !== undefined ? `Interval ms: ${plan.dueState.intervalMs}` : undefined,
    `Run: ${plan.runId}`,
    `Manifest: ${plan.manifestPath}`,
    `Receipt: ${plan.receiptPath}`,
    `Evidence: ${plan.evidencePath}`,
    `Eval result: ${plan.evalResultPath}`,
    `Dashboard: ${plan.dashboardPath}`,
    "",
    "Commands:",
    `- ${plan.commands.writeManifest.join(" ")}`,
    `- ${plan.commands.dryRun.join(" ")}`,
    `- ${plan.commands.runAndImport.join(" ")}`,
    `- ${plan.commands.gate.join(" ")}`,
    `- ${plan.commands.dashboard.join(" ")}`
  ].filter((line): line is string => line !== undefined).join("\n");
}

/**
 * Due-state of a bench schedule. There is ONE cadence engine in the repo, the durable-task one
 * (`omegaDurableTaskScheduleDueState`); this adapts the bench schedule to it so the two can never drift
 * (a differential test pins them over 1,000 random cadences).
 */
export function terminalBenchScheduleDueState(
  schedule: TerminalBenchSchedule,
  now: string = nowIso(),
  force = false
): TerminalBenchScheduledRunDueState {
  if (!Number.isFinite(Date.parse(now))) {
    throw new Error("Schedule now must be a valid ISO timestamp.");
  }
  if (schedule.lastRunAt !== undefined && !Number.isFinite(Date.parse(schedule.lastRunAt))) {
    throw new Error("Schedule lastRunAt must be a valid ISO timestamp.");
  }
  return omegaDurableTaskScheduleDueState(
    {
      protocol: OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL,
      scheduleId: schedule.id,
      taskId: schedule.id,
      cadence: schedule.cadence,
      ...(schedule.intervalMs !== undefined ? { intervalMs: schedule.intervalMs } : {}),
      ...(schedule.lastRunAt !== undefined ? { lastRunAt: schedule.lastRunAt } : {}),
      expectedStepIds: []
    },
    now,
    force
  );
}

function normalizeSchedule(options: TerminalBenchScheduledRunPlanOptions): TerminalBenchSchedule {
  if (options.schedule !== undefined) {
    return {
      ...options.schedule,
      cadence: options.cadence ?? options.schedule.cadence,
      ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
      ...(options.lastRunAt !== undefined ? { lastRunAt: options.lastRunAt } : {}),
      ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(options.agentImportPath !== undefined ? { agentImportPath: options.agentImportPath } : {}),
      ...(options.model !== undefined ? { model: options.model } : {})
    };
  }

  const presetId = options.presetId;
  const scheduleId = options.scheduleId;
  if (presetId === undefined || scheduleId === undefined) {
    throw new Error("Scheduled Terminal-Bench plans require scheduleId and presetId.");
  }

  return {
    id: scheduleId,
    presetId,
    cadence: options.cadence ?? defaultCadenceForPreset(presetId),
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    ...(options.lastRunAt !== undefined ? { lastRunAt: options.lastRunAt } : {}),
    outputDir: options.outputDir ?? defaultOutputDir,
    ...(options.agent !== undefined ? { agent: options.agent } : {}),
    ...(options.agentImportPath !== undefined ? { agentImportPath: options.agentImportPath } : {}),
    ...(options.model !== undefined ? { model: options.model } : {})
  };
}

function defaultCadenceForPreset(presetId: string): TerminalBenchScheduleCadence {
  if (presetId === "public-subset") {
    return "daily";
  }
  if (presetId === "release-candidate") {
    return "weekly";
  }
  if (presetId === "leaderboard-strict") {
    return "release";
  }
  return "manual";
}

function officialPlanCommand(
  manifest: TerminalBenchOfficialRunManifest,
  presetId: string,
  manifestPath: string
): string[] {
  return [
    "omega",
    "bench",
    "official-plan",
    "--preset",
    presetId,
    ...(manifest.runner !== "tb" ? ["--runner", manifest.runner] : []),
    ...(manifest.launcher !== undefined && manifest.launcher !== "direct" ? ["--runner-launcher", manifest.launcher] : []),
    ...(manifest.harborPackage !== undefined && manifest.harborPackage !== "harbor" ? ["--harbor-package", manifest.harborPackage] : []),
    ...(manifest.runner === "tb" && manifest.executable !== "tb" ? ["--tb", manifest.executable] : []),
    ...(manifest.runner === "harbor" && manifest.launcher !== "uvx" && manifest.executable !== "harbor" ? ["--harbor", manifest.executable] : []),
    ...(manifest.runner === "harbor" && manifest.launcher === "uvx" && manifest.executable !== "uvx" ? ["--harbor", manifest.executable] : []),
    ...officialManifestArgs(manifest),
    "--out",
    manifestPath
  ];
}

function preflightCheck(input: {
  readonly id: string;
  readonly passed: boolean;
  readonly warning?: boolean;
  readonly message: string;
  readonly remediation: string;
  readonly evidenceRef: string;
}): TerminalBenchScheduledRunPreflightCheck {
  return {
    id: input.id,
    status: input.passed ? "passed" : input.warning === true ? "warning" : "failed",
    message: input.message,
    ...(input.passed ? {} : { remediation: input.remediation }),
    evidenceRef: input.evidenceRef
  };
}

function preflightAvailabilityCheck(
  id: string,
  available: boolean | undefined,
  availableMessage: string,
  unavailableMessage: string,
  uncheckedMessage: string,
  remediation: string,
  evidenceRef: string
): TerminalBenchScheduledRunPreflightCheck {
  if (available === undefined) {
    return {
      id,
      status: "warning",
      message: uncheckedMessage,
      remediation,
      evidenceRef
    };
  }
  return preflightCheck({
    id,
    passed: available,
    message: available ? availableMessage : unavailableMessage,
    remediation,
    evidenceRef
  });
}

function preflightRunnerEnvFileCheck(input: {
  readonly path: string;
  readonly loaded?: boolean;
  readonly keys?: readonly string[];
  readonly error?: string;
}): TerminalBenchScheduledRunPreflightCheck {
  const keyCount = input.keys?.length ?? 0;
  if (input.loaded === undefined) {
    return {
      id: "runner_env_file",
      status: "warning",
      message: `Runner env file ${input.path} availability was not checked.`,
      remediation: "Check the runner env file before executing the scheduled run.",
      evidenceRef: input.path
    };
  }
  return preflightCheck({
    id: "runner_env_file",
    passed: input.loaded,
    message: input.loaded
      ? `Runner env file ${input.path} was loaded with ${keyCount} env key${keyCount === 1 ? "" : "s"}.`
      : `Runner env file ${input.path} could not be loaded.`,
    remediation: "Create the env file or pass --runner-env-file with a readable path before executing the scheduled run.",
    evidenceRef: input.path
  });
}

function preflightModelCredentialCheck(input: {
  readonly envKey: string;
  readonly available?: boolean;
  readonly source?: TerminalBenchScheduledRunPreflightCredentialSource;
}): TerminalBenchScheduledRunPreflightCheck {
  if (input.available === undefined) {
    return {
      id: "model_credential",
      status: "warning",
      message: `Model credential env ${input.envKey} availability was not checked.`,
      remediation: `Set ${input.envKey} in the shell or pass --runner-env-file with ${input.envKey} before executing the scheduled run.`,
      evidenceRef: input.envKey
    };
  }
  return preflightCheck({
    id: "model_credential",
    passed: input.available,
    message: input.available
      ? `Model credential env ${input.envKey} is available from ${credentialSourceLabel(input.source)}.`
      : `Model credential env ${input.envKey} is not available from host env, runner env file, or runner env.`,
    remediation: `Set ${input.envKey} in the shell or pass --runner-env-file with ${input.envKey} before executing the scheduled run.`,
    evidenceRef: input.envKey
  });
}

function preflightOmegaBridgeBuildCheck(
  input: TerminalBenchScheduledRunPreflightOmegaBridgeBuild
): TerminalBenchScheduledRunPreflightCheck {
  const evidenceRef = input.benchDistIndexPath ?? input.bridgePath ?? "omega-terminal-bench-bridge";
  if (input.checked === false || input.ready === undefined) {
    return {
      id: "omega_bridge_build",
      status: "warning",
      message: "Omega Terminal-Bench bridge build freshness was not checked.",
      remediation: "Run pnpm --filter @omega/bench build before executing Omega bridge benchmark runs.",
      evidenceRef
    };
  }
  return preflightCheck({
    id: "omega_bridge_build",
    passed: input.ready === true,
    message: input.ready === true
      ? "Omega Terminal-Bench bridge and bench dist asset-preflight exports are ready."
      : omegaBridgeBuildFailureMessage(input),
    remediation: "Run pnpm --filter @omega/bench build and rerun schedule-preflight before executing the benchmark.",
    evidenceRef
  });
}

function omegaBridgeBuildFailureMessage(input: TerminalBenchScheduledRunPreflightOmegaBridgeBuild): string {
  if (input.error !== undefined && input.error.trim().length > 0) {
    return `Omega Terminal-Bench bridge build is not ready: ${input.error}`;
  }
  if ((input.missingExports ?? []).length > 0) {
    return `Omega Terminal-Bench bridge build is stale; missing bench dist export(s): ${input.missingExports?.join(", ")}.`;
  }
  return "Omega Terminal-Bench bridge build is not ready.";
}

function optionalPreflightCheck(check: TerminalBenchScheduledRunPreflightCheck | undefined): TerminalBenchScheduledRunPreflightCheck[] {
  return check === undefined ? [] : [check];
}

function preflightFinding(check: TerminalBenchScheduledRunPreflightCheck): TerminalBenchSubmissionPackageFinding[] {
  if (check.status === "passed") {
    return [];
  }
  const severity = check.status === "failed" ? "critical" : "warning";
  return [{
    id: createId("tb_schedule_preflight_finding"),
    severity,
    message: check.message,
    remediation: check.remediation ?? "Review the scheduled benchmark preflight check.",
    ...(check.evidenceRef !== undefined ? { evidenceRef: check.evidenceRef } : {})
  }];
}

function omegaApiKeyEnvFromManifest(manifest: TerminalBenchOfficialRunManifest): string | undefined {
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
  return entry !== undefined ? normalizeCredentialEnvKey(entry.slice(prefix.length)) : undefined;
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
  return entry !== undefined ? normalizeCredentialEnvKey(entry.slice(prefix.length)) : undefined;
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

function normalizeCredentialEnvKey(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function credentialSourceLabel(source: TerminalBenchScheduledRunPreflightCredentialSource | undefined): string {
  if (source === "host-env") {
    return "host env";
  }
  if (source === "runner-env-file") {
    return "runner env file";
  }
  if (source === "runner-env") {
    return "runner env";
  }
  return "a checked env source";
}

function officialManifestArgs(manifest: TerminalBenchOfficialRunManifest): string[] {
  const args: string[] = [];
  appendArg(args, "--dataset", manifest.dataset);
  appendArg(args, "--dataset-path", manifest.datasetPath);
  appendArg(args, "--output-path", manifest.outputPath);
  appendArg(args, "--run-id", manifest.runId);
  appendArg(args, "--job-name", manifest.jobName);
  appendRepeatedArg(args, "--task-id", manifest.taskIds);
  appendRepeatedArg(args, "--exclude-task-id", manifest.excludeTaskIds);
  appendArg(args, "--agent", manifest.agent);
  appendArg(args, "--agent-import-path", manifest.agentImportPath);
  appendArg(args, "--model", manifest.model);
  appendArg(args, "--n-tasks", manifest.nTasks?.toString());
  appendArg(args, "--n-concurrent", manifest.nConcurrent?.toString());
  appendArg(args, "--n-attempts", manifest.nAttempts?.toString());
  if (manifest.uploadResults) {
    args.push("--upload-results");
  }
  if (manifest.uploadPublic === true) {
    args.push("--upload-public");
  }
  appendRepeatedArg(args, "--agent-kwarg", manifest.agentKwargs ?? []);
  appendRepeatedArg(args, "--agent-env", manifest.agentEnv ?? []);
  appendRepeatedArg(args, "--verifier-env", manifest.verifierEnv ?? []);
  appendRepeatedArg(args, "--mcp-config", manifest.mcpConfigs ?? []);
  appendRepeatedArg(args, "--skill", manifest.skills ?? []);
  appendRepeatedArg(args, "--share-org", manifest.shareOrgs ?? []);
  appendRepeatedArg(args, "--share-user", manifest.shareUsers ?? []);
  return args;
}

function officialRunDirForScheduleManifest(manifest: TerminalBenchOfficialRunManifest, fallbackOutputDir: string): string {
  const runName = manifest.runner === "harbor" ? manifest.jobName ?? manifest.runId : manifest.runId;
  if (runName === undefined) {
    return fallbackOutputDir;
  }
  return path.posix.join(normalizeCliPath(manifest.outputPath ?? fallbackOutputDir), runName);
}

function appendArg(args: string[], name: string, value: string | undefined): void {
  if (value !== undefined) {
    args.push(name, value);
  }
}

function appendRepeatedArg(args: string[], name: string, values: readonly string[]): void {
  for (const value of values) {
    args.push(name, value);
  }
}

function metadataField(schedule: TerminalBenchSchedule, metadata: JsonObject | undefined): { readonly metadata?: JsonObject } {
  if (schedule.metadata === undefined && metadata === undefined) {
    return {};
  }
  return {
    metadata: {
      ...(schedule.metadata ?? {}),
      ...(metadata ?? {})
    }
  };
}

function normalizeCliPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "") || ".";
}

function timestampSlug(value: string): string {
  return value.replace(/[^0-9A-Za-z]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
}
