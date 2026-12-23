import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  SIA_BUNDLED_TASKS,
  createSiaReferenceGateResult,
  createSiaReferenceRunManifest,
  importSiaReferenceRunEvidence,
  inspectSiaTaskDirectory,
  type SiaBackend,
  type SiaBundledTaskName,
  type SiaMetricDirection,
  type SiaReferenceRunEvidence,
  type SiaReferenceRunManifest,
  type SiaTaskInspection
} from "@omega/bench";
import type { JsonObject } from "@omega/core";

const SIA_PLAN_VALUE_FLAGS = [
  "--task",
  "--task-dir",
  "--max-generations",
  "--max-gen",
  "--run-id",
  "--backend",
  "--meta-model",
  "--meta_model",
  "--task-model",
  "--task_model",
  "--sia",
  "--sia-executable",
  "--cwd",
  "--working-directory",
  "--env",
  "--extra-arg",
  "--out"
] as const;

const SIA_INSPECT_VALUE_FLAGS = ["--task-dir", "--task-id", "--shared-dir", "--out"] as const;
const SIA_IMPORT_VALUE_FLAGS = ["--run-dir", "--task-inspection", "--manifest", "--primary-metric", "--metric", "--metric-direction", "--source-url", "--source-commit", "--out"] as const;
const SIA_GATE_VALUE_FLAGS = ["--evidence", "--id", "--name", "--primary-metric", "--metric", "--metric-direction", "--min-generations", "--min-evaluated-generations", "--min-primary-metric", "--max-primary-metric", "--metadata", "--out"] as const;

export async function benchSiaPlanCommand(args: string[]): Promise<number> {
  const task = valueAfter(args, "--task");
  const taskDir = valueAfter(args, "--task-dir") ?? firstPositionalArg(args, SIA_PLAN_VALUE_FLAGS);
  const manifest = createSiaReferenceRunManifest({
    ...(task !== undefined ? { task: siaTaskFromArg(task) } : {}),
    ...(task === undefined && taskDir !== undefined ? { taskDir } : {}),
    ...(optionalPositiveInt(args, "--max-generations") ?? optionalPositiveInt(args, "--max-gen") !== undefined
      ? { maxGenerations: optionalPositiveInt(args, "--max-generations") ?? optionalPositiveInt(args, "--max-gen")! }
      : {}),
    ...(valueAfter(args, "--run-id") !== undefined ? { runId: valueAfter(args, "--run-id")! } : {}),
    ...(valueAfter(args, "--backend") !== undefined ? { backend: siaBackendFromArg(valueAfter(args, "--backend")!) } : {}),
    ...(valueAfter(args, "--meta-model") ?? valueAfter(args, "--meta_model") !== undefined
      ? { metaModel: valueAfter(args, "--meta-model") ?? valueAfter(args, "--meta_model")! }
      : {}),
    ...(valueAfter(args, "--task-model") ?? valueAfter(args, "--task_model") !== undefined
      ? { taskModel: valueAfter(args, "--task-model") ?? valueAfter(args, "--task_model")! }
      : {}),
    ...(valueAfter(args, "--sia") ?? valueAfter(args, "--sia-executable") !== undefined
      ? { siaExecutable: valueAfter(args, "--sia") ?? valueAfter(args, "--sia-executable")! }
      : {}),
    ...(valueAfter(args, "--cwd") ?? valueAfter(args, "--working-directory") !== undefined
      ? { workingDirectory: valueAfter(args, "--cwd") ?? valueAfter(args, "--working-directory")! }
      : {}),
    env: valuesAfter(args, "--env"),
    extraArgs: valuesAfter(args, "--extra-arg")
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, manifest);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      manifest
    });
    return 0;
  }
  printSiaManifest(manifest, out);
  return 0;
}

export async function benchSiaInspectCommand(args: string[]): Promise<number> {
  const taskDir = valueAfter(args, "--task-dir") ?? firstPositionalArg(args, SIA_INSPECT_VALUE_FLAGS);
  if (taskDir === undefined) {
    throw new Error("Usage: omega bench sia-inspect <taskDir> [--task-id id] [--shared-dir path] [--out inspection.json] [--json]");
  }
  const inspection = await inspectSiaTaskDirectory({
    taskDir,
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...(valueAfter(args, "--shared-dir") !== undefined ? { sharedDir: valueAfter(args, "--shared-dir")! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, inspection);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      inspection
    });
    return verdictCode(inspection.ready ? 0 : 1);
  }
  printSiaTaskInspection(inspection, out);
  return verdictCode(inspection.ready ? 0 : 1);
}

export async function benchSiaImportCommand(args: string[]): Promise<number> {
  const runDir = valueAfter(args, "--run-dir") ?? firstPositionalArg(args, SIA_IMPORT_VALUE_FLAGS);
  if (runDir === undefined) {
    throw new Error("Usage: omega bench sia-import <runDir> [--task-inspection inspection.json] [--manifest manifest.json] [--primary-metric accuracy] [--out evidence.json] [--json]");
  }
  const manifest = valueAfter(args, "--manifest") !== undefined
    ? parseSiaManifest(await readJsonFile(valueAfter(args, "--manifest")!), valueAfter(args, "--manifest")!)
    : undefined;
  const taskInspection = valueAfter(args, "--task-inspection") !== undefined
    ? parseSiaTaskInspection(await readJsonFile(valueAfter(args, "--task-inspection")!), valueAfter(args, "--task-inspection")!)
    : undefined;
  const evidence = await importSiaReferenceRunEvidence({
    runDir,
    ...(manifest !== undefined ? { manifest } : {}),
    ...(taskInspection !== undefined ? { taskInspection } : {}),
    ...(valueAfter(args, "--primary-metric") ?? valueAfter(args, "--metric") !== undefined
      ? { primaryMetric: valueAfter(args, "--primary-metric") ?? valueAfter(args, "--metric")! }
      : {}),
    ...(valueAfter(args, "--metric-direction") !== undefined ? { metricDirection: siaMetricDirectionFromArg(valueAfter(args, "--metric-direction")!) } : {}),
    ...(valueAfter(args, "--source-url") !== undefined
      ? { sourceRepository: { url: valueAfter(args, "--source-url")!, ...(valueAfter(args, "--source-commit") !== undefined ? { commit: valueAfter(args, "--source-commit")! } : {}) } }
      : valueAfter(args, "--source-commit") !== undefined
        ? { sourceRepository: { url: manifest?.sourceRepository.url ?? "https://github.com/hexo-ai/sia", commit: valueAfter(args, "--source-commit")! } }
        : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, evidence);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      evidence
    });
    return 0;
  }
  printSiaEvidence(evidence, out);
  return 0;
}

export async function benchSiaGateCommand(args: string[]): Promise<number> {
  const evidencePath = valueAfter(args, "--evidence") ?? firstPositionalArg(args, SIA_GATE_VALUE_FLAGS);
  if (evidencePath === undefined) {
    throw new Error("Usage: omega bench sia-gate <evidence.json> [--primary-metric accuracy] [--min-primary-metric 0.7] [--require-improvement] [--out eval-result.json] [--json]");
  }
  const evidence = parseSiaEvidence(await readJsonFile(evidencePath), evidencePath);
  const gate = createSiaReferenceGateResult(evidence, {
    ...(valueAfter(args, "--id") !== undefined ? { id: valueAfter(args, "--id")! } : {}),
    ...(valueAfter(args, "--name") !== undefined ? { name: valueAfter(args, "--name")! } : {}),
    ...(valueAfter(args, "--primary-metric") ?? valueAfter(args, "--metric") !== undefined
      ? { primaryMetric: valueAfter(args, "--primary-metric") ?? valueAfter(args, "--metric")! }
      : {}),
    ...(valueAfter(args, "--metric-direction") !== undefined ? { metricDirection: siaMetricDirectionFromArg(valueAfter(args, "--metric-direction")!) } : {}),
    ...(optionalPositiveInt(args, "--min-generations") !== undefined ? { minGenerations: optionalPositiveInt(args, "--min-generations")! } : {}),
    ...(optionalPositiveInt(args, "--min-evaluated-generations") !== undefined ? { minEvaluatedGenerations: optionalPositiveInt(args, "--min-evaluated-generations")! } : {}),
    ...(optionalNumber(args, "--min-primary-metric") !== undefined ? { minPrimaryMetric: optionalNumber(args, "--min-primary-metric")! } : {}),
    ...(optionalNumber(args, "--max-primary-metric") !== undefined ? { maxPrimaryMetric: optionalNumber(args, "--max-primary-metric")! } : {}),
    requireImprovement: hasFlag(args, "--require-improvement"),
    ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, withOmegaEvidenceIntegrity(gate.evalResult));
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      gate
    });
    return verdictCode(gate.passed ? 0 : 1);
  }
  printSiaGate(gate, out);
  return verdictCode(gate.passed ? 0 : 1);
}

function printSiaManifest(manifest: SiaReferenceRunManifest, out: string | undefined): void {
  process.stdout.write([
    `SIA reference manifest: ${manifest.id}`,
    `Mode: ${manifest.mode}`,
    manifest.task !== undefined ? `Task: ${manifest.task}` : undefined,
    manifest.taskDir !== undefined ? `Task dir: ${manifest.taskDir}` : undefined,
    `Run id: ${manifest.runId}`,
    `Max generations: ${manifest.maxGenerations}`,
    `Backend: ${manifest.backend}`,
    `Command: ${manifest.command.join(" ")}`,
    out !== undefined ? `Manifest written: ${out}` : undefined,
    "",
    "Integrity:",
    `  Dry plan: ${manifest.integrity.commandIsDryPlan ? "yes" : "no"}`,
    `  Benchmark private: ${manifest.integrity.benchmarkPrivate ? "yes" : "no"}`,
    ...manifest.integrity.antiLeakNotes.map((note) => `  - ${note}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printSiaTaskInspection(inspection: SiaTaskInspection, out: string | undefined): void {
  process.stdout.write([
    `SIA task inspection: ${inspection.id}`,
    `Task: ${inspection.taskId}`,
    `Ready: ${inspection.ready ? "yes" : "no"}`,
    `Public files: ${inspection.publicFiles.length}`,
    `Private data present: ${inspection.privateDataPresent ? "yes" : "no"}`,
    out !== undefined ? `Inspection written: ${out}` : undefined,
    inspection.findings.length ? "" : undefined,
    inspection.findings.length ? "Findings:" : undefined,
    ...inspection.findings.map((finding) => `- ${finding}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printSiaEvidence(evidence: SiaReferenceRunEvidence, out: string | undefined): void {
  process.stdout.write([
    `SIA reference evidence: ${evidence.id}`,
    `Run: ${evidence.runId}`,
    evidence.taskId !== undefined ? `Task: ${evidence.taskId}` : undefined,
    `Generations: ${evidence.summary.totalGenerations}`,
    `Evaluated: ${evidence.summary.evaluatedGenerations}`,
    evidence.summary.primaryMetric !== undefined ? `Primary metric: ${evidence.summary.primaryMetric}` : undefined,
    evidence.summary.bestMetricValue !== undefined ? `Best value: ${evidence.summary.bestMetricValue}` : undefined,
    evidence.summary.improvementDelta !== undefined ? `Delta: ${evidence.summary.improvementDelta}` : undefined,
    out !== undefined ? `Evidence written: ${out}` : undefined,
    "",
    "Integrity:",
    `  Private data not imported: ${evidence.integrity.privateDataNotImported ? "yes" : "no"}`,
    `  Execution logs hashed: ${evidence.integrity.executionLogsHashed ? "yes" : "no"}`
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printSiaGate(
  gate: ReturnType<typeof createSiaReferenceGateResult>,
  out: string | undefined
): void {
  process.stdout.write([
    `SIA reference gate: ${gate.passed ? "passed" : "failed"}`,
    `Eval result: ${gate.evalResult.id}`,
    `Evidence: ${gate.evidenceId}`,
    `Score: ${gate.evalResult.score.toFixed(4)}`,
    gate.thresholds.primaryMetric !== undefined ? `Metric: ${gate.thresholds.primaryMetric}` : undefined,
    out !== undefined ? `Eval result written: ${out}` : undefined,
    gate.reasons.length ? "" : undefined,
    gate.reasons.length ? "Reasons:" : undefined,
    ...gate.reasons.map((reason) => `- ${reason}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function parseSiaManifest(raw: unknown, label: string): SiaReferenceRunManifest {
  const manifest = isJsonObject(raw) && isJsonObject(raw.manifest) ? raw.manifest : raw;
  if (!isJsonObject(manifest) || manifest.protocol !== "omega-sia-reference-run-manifest/v0" || !Array.isArray(manifest.command)) {
    throw new Error(`SIA manifest file must contain omega-sia-reference-run-manifest/v0: ${label}`);
  }
  return manifest as unknown as SiaReferenceRunManifest;
}

function parseSiaTaskInspection(raw: unknown, label: string): SiaTaskInspection {
  const inspection = isJsonObject(raw) && isJsonObject(raw.inspection) ? raw.inspection : raw;
  if (!isJsonObject(inspection) || inspection.protocol !== "omega-sia-task-inspection/v0" || typeof inspection.id !== "string") {
    throw new Error(`SIA task inspection file must contain omega-sia-task-inspection/v0: ${label}`);
  }
  return inspection as unknown as SiaTaskInspection;
}

function parseSiaEvidence(raw: unknown, label: string): SiaReferenceRunEvidence {
  const evidence = isJsonObject(raw) && isJsonObject(raw.evidence) ? raw.evidence : raw;
  if (!isJsonObject(evidence) || evidence.protocol !== "omega-sia-reference-run-evidence/v0" || typeof evidence.id !== "string") {
    throw new Error(`SIA evidence file must contain omega-sia-reference-run-evidence/v0: ${label}`);
  }
  return evidence as unknown as SiaReferenceRunEvidence;
}

function siaTaskFromArg(value: string): SiaBundledTaskName {
  if ((SIA_BUNDLED_TASKS as readonly string[]).includes(value)) {
    return value as SiaBundledTaskName;
  }
  throw new Error(`Unsupported SIA bundled task: ${value}`);
}

function siaBackendFromArg(value: string): SiaBackend {
  if (value === "claude" || value === "openhands") {
    return value;
  }
  throw new Error(`Unsupported SIA backend: ${value}`);
}

function siaMetricDirectionFromArg(value: string): SiaMetricDirection {
  if (value === "higher" || value === "maximize" || value === "higher-is-better") {
    return "higher-is-better";
  }
  if (value === "lower" || value === "minimize" || value === "lower-is-better") {
    return "lower-is-better";
  }
  throw new Error(`Unsupported SIA metric direction: ${value}`);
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

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function optionalPositiveInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return parsed;
}

function optionalNumber(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} must be a number.`);
  }
  return parsed;
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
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

function valueAfter(args: readonly string[], flag: string): string | undefined {
  return valuesAfter(args, flag)[0];
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Known issue #80: a gate's --out eval result is release evidence (omega release create --eval-result), so it
// records a sha256 digest of its content. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";
import { verdictCode } from "./telemetry/exit-reason.js";
