import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createTerminalBenchRegressionSuiteFromRepairRecord,
  FileTerminalBenchRepairCheckpointStore,
  FileTerminalBenchWorkspaceSnapshotStore,
  loadTerminalBenchTask,
  summarizeRepairRunRecord,
  summarizeTerminalBenchRepairCheckpoint,
  summarizeTerminalBenchRepairFailureReport,
  summarizeTerminalBenchWorkspaceSnapshot,
  terminalBenchRepairCheckpointResumeSteps,
  type TerminalBenchFailureCategory,
  type TerminalBenchRepairCheckpoint,
  type TerminalBenchRepairCheckpointStatus,
  type TerminalBenchRepairRunRecord,
  type TerminalBenchWorkspaceSnapshot
} from "@omega/bench";
import { withTerminalBenchRepairRunStore } from "./bench-run-stores.js";

export async function benchRepairListCommand(args: string[]): Promise<number> {
  const storePath = requiredRepairStorePath(args);
  const records = await withTerminalBenchRepairRunStore(storePath, (store) => store.list({
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--branch-id") !== undefined ? { branchId: valueAfter(args, "--branch-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: repairStatusFromArg(valueAfter(args, "--status")!) } : {}),
    ...(valueAfter(args, "--failure-category") !== undefined ? { failureCategory: repairFailureCategoryFromArg(valueAfter(args, "--failure-category")!) } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  }));

  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      count: records.length,
      records: records.map(summarizeRepairRunRecord)
    });
    return 0;
  }

  process.stdout.write(
    [
      `Repair store: ${storePath}`,
      `Runs: ${records.length}`,
      "",
      ...records.map((record) => {
        const branch = record.branchId ? ` branch=${record.branchId}` : "";
        const parent = record.parentRunId ? ` parent=${record.parentRunId}` : "";
        const failure = record.failureAnalysis ? ` failure=${record.failureAnalysis.primaryCategory}` : "";
        return `- ${record.id}: ${record.status} task=${record.taskId}${branch}${parent}${failure} steps=${record.steps} inherited=${record.inheritedSteps}`;
      })
    ].join("\n") + "\n"
  );
  return 0;
}

export async function benchRepairCheckpointsCommand(args: string[]): Promise<number> {
  const storePath = requiredRepairCheckpointStorePath(args);
  const store = new FileTerminalBenchRepairCheckpointStore(storePath);
  const checkpoints = await store.list({
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--run-id") !== undefined ? { runId: valueAfter(args, "--run-id")! } : {}),
    ...(valueAfter(args, "--branch-id") !== undefined ? { branchId: valueAfter(args, "--branch-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: repairCheckpointStatusFromArg(valueAfter(args, "--status")!) } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  });

  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      count: checkpoints.length,
      checkpoints: checkpoints.map(summarizeTerminalBenchRepairCheckpoint)
    });
    return 0;
  }

  process.stdout.write(
    [
      `Repair checkpoint store: ${storePath}`,
      `Checkpoints: ${checkpoints.length}`,
      "",
      ...checkpoints.map((checkpoint) => {
        const branch = checkpoint.branchId ? ` branch=${checkpoint.branchId}` : "";
        const step = checkpoint.stepId ? ` step=${checkpoint.stepId}` : "";
        return `- ${checkpoint.id}: ${checkpoint.status} run=${checkpoint.runId} task=${checkpoint.taskId}${branch}${step} resumable=${checkpoint.resumableSteps}`;
      })
    ].join("\n") + "\n"
  );
  return 0;
}

export async function benchRepairCheckpointGetCommand(args: string[]): Promise<number> {
  const storePath = requiredRepairCheckpointStorePath(args);
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--checkpoint-store", "--repair-checkpoint-store", "--id"]);
  if (!id) {
    throw new Error("Usage: omega bench repair-checkpoint-get <checkpointId> --checkpoint-store .omega/bench-repair-checkpoints.json");
  }
  const store = new FileTerminalBenchRepairCheckpointStore(storePath);
  const checkpoint = await store.get(id);
  if (checkpoint === undefined) {
    throw new Error(`Repair checkpoint not found: ${id}`);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      checkpoint: summarizeTerminalBenchRepairCheckpoint(checkpoint),
      resumableSteps: terminalBenchRepairCheckpointResumeSteps(checkpoint)
    });
    return 0;
  }

  printBenchRepairCheckpoint(storePath, checkpoint);
  return 0;
}

export async function benchRepairSnapshotsCommand(args: string[]): Promise<number> {
  const storePath = requiredWorkspaceSnapshotStorePath(args);
  const store = new FileTerminalBenchWorkspaceSnapshotStore(storePath);
  const snapshots = await store.list({
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--run-id") !== undefined ? { runId: valueAfter(args, "--run-id")! } : {}),
    ...(valueAfter(args, "--checkpoint-id") !== undefined ? { checkpointId: valueAfter(args, "--checkpoint-id")! } : {}),
    ...(valueAfter(args, "--branch-id") !== undefined ? { branchId: valueAfter(args, "--branch-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: repairCheckpointStatusFromArg(valueAfter(args, "--status")!) } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  });

  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      count: snapshots.length,
      snapshots: snapshots.map(summarizeTerminalBenchWorkspaceSnapshot)
    });
    return 0;
  }

  process.stdout.write(
    [
      `Workspace snapshot store: ${storePath}`,
      `Snapshots: ${snapshots.length}`,
      "",
      ...snapshots.map((snapshot) => {
        const checkpoint = snapshot.checkpointId ? ` checkpoint=${snapshot.checkpointId}` : "";
        const branch = snapshot.branchId ? ` branch=${snapshot.branchId}` : "";
        return `- ${snapshot.id}: task=${snapshot.taskId} run=${snapshot.runId ?? "n/a"}${checkpoint}${branch} files=${snapshot.fileCount} skipped=${snapshot.skippedCount} fingerprint=${cutShaped(snapshot.fingerprint, 12, HEX_SHAPE)}`;
      })
    ].join("\n") + "\n"
  );
  return 0;
}

export async function benchRepairSnapshotGetCommand(args: string[]): Promise<number> {
  const storePath = requiredWorkspaceSnapshotStorePath(args);
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--snapshot-store", "--workspace-snapshot-store", "--id"]);
  if (!id) {
    throw new Error("Usage: omega bench repair-snapshot-get <snapshotId> --snapshot-store .omega/bench-workspace-snapshots.json");
  }
  const store = new FileTerminalBenchWorkspaceSnapshotStore(storePath);
  const snapshot = await store.get(id);
  if (snapshot === undefined) {
    throw new Error(`Workspace snapshot not found: ${id}`);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      snapshot: summarizeTerminalBenchWorkspaceSnapshot(snapshot),
      files: snapshot.files,
      skipped: snapshot.skipped
    });
    return 0;
  }

  printBenchRepairSnapshot(storePath, snapshot);
  return 0;
}

export async function benchRepairReportCommand(args: string[]): Promise<number> {
  const storePath = requiredRepairStorePath(args);
  const records = await withTerminalBenchRepairRunStore(storePath, (store) => store.list({
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--branch-id") !== undefined ? { branchId: valueAfter(args, "--branch-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: repairStatusFromArg(valueAfter(args, "--status")!) } : {}),
    ...(valueAfter(args, "--failure-category") !== undefined ? { failureCategory: repairFailureCategoryFromArg(valueAfter(args, "--failure-category")!) } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  }));
  const report = summarizeTerminalBenchRepairFailureReport(records);

  if (hasFlag(args, "--json")) {
    writeJson({ store: storePath, report });
    return 0;
  }

  const categories = Object.entries(report.categoryCounts)
    .filter(([, count]) => count > 0)
    .map(([category, count]) => `- ${category}: ${count}`);
  const signals = report.learningSignals.map((signal) => `- ${signal.category}: ${signal.lesson}`);
  process.stdout.write(
    [
      `Repair store: ${storePath}`,
      `Runs: ${report.totalRuns}`,
      `Status: passed=${report.statusCounts.passed} failed=${report.statusCounts.failed} error=${report.statusCounts.error}`,
      "",
      "Failure categories:",
      ...(categories.length ? categories : ["- none"]),
      "",
      "Learning signals:",
      ...(signals.length ? signals : ["- none"])
    ].join("\n") + "\n"
  );
  return 0;
}

export async function benchRepairRegressionCommand(args: string[]): Promise<number> {
  const storePath = requiredRepairStorePath(args);
  const outputPath = valueAfter(args, "--out");
  if (!outputPath) {
    throw new Error("Usage: omega bench repair-regression <runId> --repair-store .omega/bench-repairs.json --out .omega/regressions/tbench.eval.json");
  }
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--repair-store", "--id", "--out", "--task-dir", "--reviewed-by"]);
  if (!id) {
    throw new Error("Usage: omega bench repair-regression <runId> --repair-store .omega/bench-repairs.json --out .omega/regressions/tbench.eval.json");
  }
  const record = await withTerminalBenchRepairRunStore(storePath, (store) => store.get(id));
  if (record === undefined) {
    throw new Error(`Repair run not found: ${id}`);
  }

  const taskDir = valueAfter(args, "--task-dir");
  const task = taskDir !== undefined ? await loadTerminalBenchTask(taskDir) : undefined;
  const regression = createTerminalBenchRegressionSuiteFromRepairRecord(record, {
    ...(task !== undefined ? { task } : {}),
    includeTaskInput: hasFlag(args, "--include-task-input"),
    ...(valueAfter(args, "--reviewed-by") !== undefined ? { reviewedBy: valueAfter(args, "--reviewed-by")! } : {}),
    metadata: {
      sourceStore: storePath,
      command: "bench repair-regression"
    }
  });
  await writeJsonFile(outputPath, regression.suite);

  if (hasFlag(args, "--json")) {
    writeJson({
      out: outputPath,
      suiteId: regression.suite.id,
      cases: regression.suite.cases.length,
      sourceRepairRunId: regression.sourceRepairRunId,
      taskId: regression.taskId,
      taskInputIncluded: regression.taskInputIncluded,
      replayable: regression.replayable,
      primaryFailureCategory: regression.primaryFailureCategory ?? ""
    });
    return 0;
  }

  process.stdout.write(
    [
      `Regression suite: ${outputPath}`,
      `Suite: ${regression.suite.id}`,
      `Source repair run: ${regression.sourceRepairRunId}`,
      `Task: ${regression.taskId}`,
      `Task input included: ${regression.taskInputIncluded ? "yes" : "no"}`,
      `Replayable: ${regression.replayable ? "yes" : "no"}`,
      regression.primaryFailureCategory ? `Primary failure category: ${regression.primaryFailureCategory}` : undefined
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n") + "\n"
  );
  return 0;
}

export async function benchRepairGetCommand(args: string[]): Promise<number> {
  const storePath = requiredRepairStorePath(args);
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--repair-store", "--id"]);
  if (!id) {
    throw new Error("Usage: omega bench repair-get <runId> --repair-store .omega/bench-repairs.json");
  }
  const record = await withTerminalBenchRepairRunStore(storePath, (store) => store.get(id));
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson({ store: maskEchoedField(storePath), id: maskEchoedField(id), found: false });
      return 0;
    }
    process.stdout.write(`Repair run not found: ${maskEchoedValue(id)}\n`);
    return 0;
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      found: true,
      record,
      summary: summarizeRepairRunRecord(record)
    });
    return 0;
  }

  printBenchRepairRecord(storePath, record);
  return 0;
}

function printBenchRepairRecord(storePath: string, record: TerminalBenchRepairRunRecord): void {
  const validation = record.result.finalValidation;
  const lines = [
    `Repair run: ${record.id}`,
    `Store: ${storePath}`,
    `Task: ${record.taskId}`,
    `Status: ${record.status}`,
    record.failureAnalysis ? `Failure category: ${record.failureAnalysis.primaryCategory}` : undefined,
    record.branchId ? `Branch: ${record.branchId}` : undefined,
    record.parentRunId ? `Parent: ${record.parentRunId}` : undefined,
    record.resumeFromRunId ? `Resumed from: ${record.resumeFromRunId}` : undefined,
    `Steps: ${record.steps} (${record.inheritedSteps} inherited)`,
    `Iterations: ${record.iterationsCompleted}`,
    validation ? `Final validation: ${validation.passed ? "passed" : "failed"}` : undefined,
    "",
    ...record.result.steps.map((step) => {
      const validationSummary = step.validation ? ` validation=${step.validation.passed ? "passed" : "failed"}` : "";
      const run = step.runId ? ` run=${step.runId}` : "";
      return `- i${step.iteration} [${step.phase}] ${step.status}${run} tools=${step.toolResults.length}${validationSummary}`;
    }),
    record.failureAnalysis ? "" : undefined,
    record.failureAnalysis ? "Failure findings:" : undefined,
    ...(record.failureAnalysis?.findings.map((finding) => `- ${finding.category}: ${finding.message} Remediation: ${finding.remediation}`) ?? []),
    record.failureAnalysis ? "" : undefined,
    record.failureAnalysis ? "Learning signals:" : undefined,
    ...(record.failureAnalysis?.learningSignals.map((signal) => `- ${signal.category}: ${signal.lesson}`) ?? [])
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printBenchRepairCheckpoint(storePath: string, checkpoint: TerminalBenchRepairCheckpoint): void {
  const lines = [
    `Repair checkpoint: ${checkpoint.id}`,
    `Store: ${storePath}`,
    `Run: ${checkpoint.runId}`,
    `Task: ${checkpoint.taskId}`,
    `Status: ${checkpoint.status}`,
    checkpoint.branchId ? `Branch: ${checkpoint.branchId}` : undefined,
    checkpoint.parentRunId ? `Parent: ${checkpoint.parentRunId}` : undefined,
    checkpoint.resumeFromRunId ? `Resumed from: ${checkpoint.resumeFromRunId}` : undefined,
    `Sequence: ${checkpoint.sequence}`,
    `Iteration: ${checkpoint.iteration}`,
    checkpoint.phase ? `Phase: ${checkpoint.phase}` : undefined,
    checkpoint.stepId ? `Step: ${checkpoint.stepId}` : undefined,
    `Steps: ${checkpoint.steps.length}`,
    `Resumable steps: ${checkpoint.resumableSteps}`,
    checkpoint.latestValidation ? `Latest validation: ${checkpoint.latestValidation.passed ? "passed" : "failed"}` : undefined,
    checkpoint.lastRunId ? `Last run: ${checkpoint.lastRunId}` : undefined,
    checkpoint.lastTraceId ? `Last trace: ${checkpoint.lastTraceId}` : undefined,
    checkpoint.workspaceSnapshot
      ? `Workspace snapshot: ${checkpoint.workspaceSnapshot.id} files=${checkpoint.workspaceSnapshot.fileCount} skipped=${checkpoint.workspaceSnapshot.skippedCount}`
      : undefined,
    checkpoint.error ? `Error: ${checkpoint.error}` : undefined,
    "",
    ...checkpoint.steps.map((step) => {
      const validationSummary = step.validation ? ` validation=${step.validation.passed ? "passed" : "failed"}` : "";
      const run = step.runId ? ` run=${step.runId}` : "";
      return `- i${step.iteration} [${step.phase}] ${step.status}${run} tools=${step.toolResults.length}${validationSummary}`;
    })
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printBenchRepairSnapshot(storePath: string, snapshot: TerminalBenchWorkspaceSnapshot): void {
  const lines = [
    `Workspace snapshot: ${snapshot.id}`,
    `Store: ${storePath}`,
    `Task: ${snapshot.taskId}`,
    snapshot.runId ? `Run: ${snapshot.runId}` : undefined,
    snapshot.checkpointId ? `Checkpoint: ${snapshot.checkpointId}` : undefined,
    snapshot.branchId ? `Branch: ${snapshot.branchId}` : undefined,
    snapshot.status ? `Status: ${snapshot.status}` : undefined,
    snapshot.phase ? `Phase: ${snapshot.phase}` : undefined,
    `Sandbox: ${snapshot.sandboxMode}`,
    `Files: ${snapshot.fileCount}`,
    `Skipped: ${snapshot.skippedCount}`,
    `Total bytes: ${snapshot.totalBytes}`,
    `Fingerprint: ${snapshot.fingerprint}`,
    `Benchmark private: ${snapshot.benchmarkPrivate ? "yes" : "no"}`,
    "",
    "Files:",
    ...snapshot.files.slice(0, 50).map((file) => `- ${file.path} ${file.bytes}b ${cutShaped(file.sha256, 12, HEX_SHAPE)}`),
    snapshot.files.length > 50 ? `- ... ${snapshot.files.length - 50} more files` : undefined,
    snapshot.skipped.length ? "" : undefined,
    snapshot.skipped.length ? "Skipped:" : undefined,
    ...snapshot.skipped.slice(0, 50).map((file) => `- ${file.path} ${file.reason}${file.bytes !== undefined ? ` ${file.bytes}b` : ""}`),
    snapshot.skipped.length > 50 ? `- ... ${snapshot.skipped.length - 50} more skipped files` : undefined
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function requiredRepairStorePath(args: readonly string[]): string {
  const storePath = valueAfter(args, "--repair-store");
  if (!storePath) {
    throw new Error("--repair-store is required.");
  }
  return storePath;
}

function requiredRepairCheckpointStorePath(args: readonly string[]): string {
  const storePath = valueAfter(args, "--checkpoint-store") ?? valueAfter(args, "--repair-checkpoint-store");
  if (!storePath) {
    throw new Error("--checkpoint-store is required.");
  }
  return storePath;
}

function requiredWorkspaceSnapshotStorePath(args: readonly string[]): string {
  const storePath = valueAfter(args, "--snapshot-store") ?? valueAfter(args, "--workspace-snapshot-store");
  if (!storePath) {
    throw new Error("--snapshot-store is required.");
  }
  return storePath;
}

function repairStatusFromArg(value: string): "passed" | "failed" | "error" {
  if (value === "passed" || value === "failed" || value === "error") {
    return value;
  }
  throw new Error(`Unsupported repair status: ${value}`);
}

function repairCheckpointStatusFromArg(value: string): TerminalBenchRepairCheckpointStatus {
  if (
    value === "started" ||
    value === "phase_started" ||
    value === "phase_completed" ||
    value === "validation_passed" ||
    value === "finalized" ||
    value === "error"
  ) {
    return value;
  }
  throw new Error(`Unsupported repair checkpoint status: ${value}`);
}

function repairFailureCategoryFromArg(value: string): TerminalBenchFailureCategory {
  const aliases: Record<string, TerminalBenchFailureCategory> = {
    dependency: "dependency_missing",
    syntax_or_compile: "syntax_or_compile_error",
    tool: "tool_error",
    sandbox: "sandbox_error",
    controller: "controller_error"
  };
  const canonical = aliases[value] ?? value;
  if (
    canonical === "missing_artifact" ||
    canonical === "dependency_missing" ||
    canonical === "syntax_or_compile_error" ||
    canonical === "test_assertion" ||
    canonical === "timeout" ||
    canonical === "permission" ||
    canonical === "tool_error" ||
    canonical === "sandbox_error" ||
    canonical === "controller_error" ||
    canonical === "insufficient_action" ||
    canonical === "unknown"
  ) {
    return canonical;
  }
  throw new Error(`Unsupported repair failure category: ${value}`);
}

/** A present --limit must be a positive integer: silently dropping a malformed one would return EVERY record. */
function optionalPositiveInt<T extends string>(args: readonly string[], flag: string, key: T): Record<T, number> | Record<string, never> {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return {};
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return { [key]: parsed } as Record<T, number>;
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

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.${process.pid}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmpPath, outputPath);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedField, maskEchoedValue } from "./environment-variable-name.js";
// fw107d (fi-security FW107B-R32-RESUME-DISPOSITION-r1, BC-036): a loaded snapshot's fingerprint and file sha256s are file-supplied text.
import { cutShaped, HEX_SHAPE } from "./display-cut.js";
