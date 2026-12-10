import { createHash } from "node:crypto";
import { nowIso, type JsonObject, type JsonValue } from "@omega/core";
import type {
  TerminalBenchHarborRepairProof,
  TerminalBenchHarborRepairProofOptions,
  TerminalBenchHarborRepairProofRepairRef,
  TerminalBenchHarborRepairProofStatus,
  TerminalBenchHarborRepairProofTrialRef,
  TerminalBenchLoopPhase,
  TerminalBenchOfficialTrialEvidence,
  TerminalBenchRepairRunRecord,
  TerminalBenchRepairRunResult
} from "./types.js";

export const OMEGA_TERMINAL_BENCH_HARBOR_REPAIR_PROOF_PROTOCOL =
  "omega-terminal-bench-harbor-repair-proof/v0" as const;

export const DEFAULT_TERMINAL_BENCH_HARBOR_REPAIR_PROOF_PHASES = [
  "inspect",
  "hypothesize",
  "edit",
  "narrow-test",
  "full-test"
] as const satisfies readonly TerminalBenchLoopPhase[];

export function createTerminalBenchHarborRepairProof(
  options: TerminalBenchHarborRepairProofOptions
): TerminalBenchHarborRepairProof {
  const maxIntegrityViolations = nonNegativeInteger(options.maxIntegrityViolations ?? 0, "maxIntegrityViolations");
  const requireUnresolvedSourceTrial = options.requireUnresolvedSourceTrial ?? true;
  const requirePristineRepairGrade = options.requirePristineRepairGrade ?? true;
  const requireSafeRepairRuntime = options.requireSafeRepairRuntime ?? true;
  const requiredRepairPhases = uniquePhases(options.requiredRepairPhases ?? DEFAULT_TERMINAL_BENCH_HARBOR_REPAIR_PROOF_PHASES);
  const trial = selectHarborRepairProofTrial(options);
  const repair = repairProofRepairRef(options.repairRecord, options.repairResult);
  const reasons = harborRepairProofReasons({
    trial,
    repair,
    sourceBridgeIntegrityViolations: options.evidence.integrity.bridgeIntegrityViolations,
    maxIntegrityViolations,
    requireUnresolvedSourceTrial,
    requirePristineRepairGrade,
    requireSafeRepairRuntime,
    requiredRepairPhases
  });
  const status = harborRepairProofStatus(reasons, repair);
  const createdAt = options.now ?? nowIso();
  const commands = harborRepairProofCommands(options, trial);
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_HARBOR_REPAIR_PROOF_PROTOCOL,
    createdAt,
    status,
    evidenceId: options.evidence.id,
    runDir: options.evidence.runDir,
    runId: options.evidence.metadata.runId,
    dataset: options.evidence.metadata.datasetName ?? options.evidence.metadata.datasetPath,
    datasetVersion: options.evidence.metadata.datasetVersion,
    modelName: options.evidence.metadata.modelName,
    trial,
    repair,
    gates: {
      passed: status === "passed",
      reasons,
      maxIntegrityViolations,
      requireUnresolvedSourceTrial,
      requirePristineRepairGrade,
      requireSafeRepairRuntime,
      requiredRepairPhases
    },
    commands,
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: options.evidence.integrity.instructionsRedacted,
      rawTrialInstructionImported: false,
      zeroIntegrityRequired: maxIntegrityViolations === 0,
      sourceBridgeIntegrityViolations: options.evidence.integrity.bridgeIntegrityViolations,
      sourceTrialIntegrityViolations: trial.integrityViolations,
      repairIntegrityViolations: repair?.integrityViolations ?? 0,
      antiLeakNotes: [
        "This proof is benchmark-private and stores only redacted official evidence, selected trial refs, sidecar refs, and repair summaries.",
        "A broad Harbor run is not ready until the selected failed trial has repair evidence with pristine grading and zero integrity violations unless explicitly waived.",
        "Exact task instructions, hidden tests, solutions, raw logs, and task-private command trajectories must not be promoted from this proof."
      ]
    },
    metadata: options.metadata
  }) as Omit<TerminalBenchHarborRepairProof, "id">;
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return {
    ...shape,
    id: `tb_harbor_repair_proof_${fingerprint.slice(0, 16)}`
  };
}

export function terminalBenchHarborRepairProofToJson(proof: TerminalBenchHarborRepairProof): JsonObject {
  return cleanObject(proof) as unknown as JsonObject;
}

export function parseTerminalBenchHarborRepairProof(
  value: unknown,
  source = "Terminal-Bench Harbor repair proof"
): TerminalBenchHarborRepairProof {
  const candidate = isJsonObject(value) && isJsonObject(value.proof) ? value.proof : value;
  if (!isJsonObject(candidate) || candidate.protocol !== OMEGA_TERMINAL_BENCH_HARBOR_REPAIR_PROOF_PROTOCOL) {
    throw new Error(`${source} is not an ${OMEGA_TERMINAL_BENCH_HARBOR_REPAIR_PROOF_PROTOCOL} artifact.`);
  }
  return candidate as unknown as TerminalBenchHarborRepairProof;
}

export function summarizeTerminalBenchHarborRepairProof(proof: TerminalBenchHarborRepairProof): JsonObject {
  return cleanObject({
    protocol: proof.protocol,
    id: proof.id,
    status: proof.status,
    evidenceId: proof.evidenceId,
    runId: proof.runId,
    taskId: proof.trial.taskId,
    trialName: proof.trial.trialName,
    failureMode: proof.trial.failureMode,
    repairRunId: proof.repair?.runId,
    repairStatus: proof.repair?.status,
    passed: proof.gates.passed,
    reasons: proof.gates.reasons.length,
    sourceBridgeIntegrityViolations: proof.integrity.sourceBridgeIntegrityViolations,
    sourceTrialIntegrityViolations: proof.integrity.sourceTrialIntegrityViolations,
    repairIntegrityViolations: proof.integrity.repairIntegrityViolations
  }) as unknown as JsonObject;
}

function selectHarborRepairProofTrial(options: TerminalBenchHarborRepairProofOptions): TerminalBenchHarborRepairProofTrialRef {
  const explicitMatches = options.evidence.trials.filter((trial) => trialMatches(trial, options));
  const selected = explicitMatches.find((trial) => trial.isResolved !== true)
    ?? explicitMatches[0]
    ?? options.evidence.trials.find((trial) => trial.isResolved !== true);
  if (selected === undefined) {
    throw new Error("Terminal-Bench Harbor repair proof requires an unresolved official trial or an explicit matching trial.");
  }
  return cleanObject({
    id: selected.id,
    taskId: selected.taskId,
    trialName: selected.trialName,
    failureMode: selected.failureMode,
    isResolved: selected.isResolved,
    integrityViolations: selected.integrityViolations,
    bridgeMetadataPath: selected.bridgeMetadataPath,
    codeWorker: selected.codeWorker
  }) as TerminalBenchHarborRepairProofTrialRef;
}

function trialMatches(trial: TerminalBenchOfficialTrialEvidence, options: TerminalBenchHarborRepairProofOptions): boolean {
  if (options.trialId !== undefined && trial.id !== options.trialId) {
    return false;
  }
  if (options.trialName !== undefined && trial.trialName !== options.trialName) {
    return false;
  }
  if (options.taskId !== undefined && trial.taskId !== options.taskId) {
    return false;
  }
  return options.trialId !== undefined || options.trialName !== undefined || options.taskId !== undefined;
}

function repairProofRepairRef(
  record: TerminalBenchRepairRunRecord | undefined,
  result: TerminalBenchRepairRunResult | undefined
): TerminalBenchHarborRepairProofRepairRef | undefined {
  const repair = result ?? record?.result;
  if (repair === undefined) {
    return undefined;
  }
  const traceIds = uniqueSorted([
    ...(record?.traceIds ?? []),
    ...repair.steps.flatMap((step) => step.traceId !== undefined ? [step.traceId] : []),
    ...(repair.finalRun?.traceId !== undefined ? [repair.finalRun.traceId] : [])
  ]);
  const runIds = uniqueSorted([
    ...(record?.runIds ?? []),
    ...repair.steps.flatMap((step) => step.runId !== undefined ? [step.runId] : []),
    ...(repair.finalRun?.id !== undefined ? [repair.finalRun.id] : [])
  ]);
  return cleanObject({
    runId: repair.id,
    status: repair.status,
    providerId: record?.providerId,
    sandboxMode: record?.sandboxMode,
    safeIntegrity: typeof record?.metadata?.safeIntegrity === "boolean" ? record.metadata.safeIntegrity : undefined,
    branchId: repair.branchId,
    parentRunId: repair.parentRunId,
    resumeFromRunId: repair.resumeFromRunId,
    inheritedSteps: repair.inheritedSteps,
    steps: repair.steps.length,
    phases: uniquePhases(repair.steps.map((step) => step.phase)),
    finalValidationPassed: repair.finalValidation?.passed,
    pristineGraded: repair.finalValidation?.pristineGraded ?? repair.integrity?.pristineGraded,
    antiLeakChecksPassed: repair.integrity?.antiLeakChecksPassed,
    integrityFailed: repair.integrity?.integrityFailed,
    integrityViolations: repair.integrity?.violations.length ?? 0,
    traceIds,
    runIds
  }) as TerminalBenchHarborRepairProofRepairRef;
}

function harborRepairProofReasons(input: {
  readonly trial: TerminalBenchHarborRepairProofTrialRef;
  readonly repair: TerminalBenchHarborRepairProofRepairRef | undefined;
  readonly sourceBridgeIntegrityViolations: number;
  readonly maxIntegrityViolations: number;
  readonly requireUnresolvedSourceTrial: boolean;
  readonly requirePristineRepairGrade: boolean;
  readonly requireSafeRepairRuntime: boolean;
  readonly requiredRepairPhases: readonly TerminalBenchLoopPhase[];
}): string[] {
  const reasons: string[] = [];
  if (input.requireUnresolvedSourceTrial && input.trial.isResolved === true) {
    reasons.push(`selected trial ${input.trial.trialName} is already resolved`);
  }
  if (input.trial.integrityViolations > input.maxIntegrityViolations) {
    reasons.push(`source trial integrity violations ${input.trial.integrityViolations} exceeds allowed ${input.maxIntegrityViolations}`);
  }
  if (input.sourceBridgeIntegrityViolations > input.maxIntegrityViolations) {
    reasons.push(`source run bridge integrity violations ${input.sourceBridgeIntegrityViolations} exceeds allowed ${input.maxIntegrityViolations}`);
  }
  if (input.repair === undefined) {
    reasons.push("repair run evidence not provided");
    return reasons;
  }
  if (input.repair.status !== "passed") {
    reasons.push(`repair run ${input.repair.runId} status is ${input.repair.status}`);
  }
  if (input.repair.finalValidationPassed !== true) {
    reasons.push(`repair run ${input.repair.runId} does not have passing final validation`);
  }
  if (input.requirePristineRepairGrade && input.repair.pristineGraded !== true) {
    reasons.push(`repair run ${input.repair.runId} was not pristine graded`);
  }
  if (input.requireSafeRepairRuntime && !isSafeRepairRuntime(input.repair)) {
    reasons.push(`repair run ${input.repair.runId} is missing safe repair runtime provenance`);
  }
  if (input.repair.integrityViolations > input.maxIntegrityViolations) {
    reasons.push(`repair integrity violations ${input.repair.integrityViolations} exceeds allowed ${input.maxIntegrityViolations}`);
  }
  if (input.repair.antiLeakChecksPassed === false || input.repair.integrityFailed === true) {
    reasons.push(`repair run ${input.repair.runId} failed anti-leak integrity checks`);
  }
  const missingPhases = input.requiredRepairPhases.filter((phase) => !input.repair!.phases.includes(phase));
  if (missingPhases.length > 0) {
    reasons.push(`repair run ${input.repair.runId} is missing required phases: ${missingPhases.join(", ")}`);
  }
  return uniquePreserveOrder(reasons);
}

function isSafeRepairRuntime(repair: TerminalBenchHarborRepairProofRepairRef): boolean {
  return repair.safeIntegrity === true || repair.sandboxMode === "local-safe-integrity";
}

function harborRepairProofStatus(
  reasons: readonly string[],
  repair: TerminalBenchHarborRepairProofRepairRef | undefined
): TerminalBenchHarborRepairProofStatus {
  if (repair === undefined) {
    return reasons.some((reason) => !reason.includes("repair run evidence not provided")) ? "blocked" : "ready";
  }
  return reasons.length === 0 ? "passed" : "failed";
}

function harborRepairProofCommands(
  options: TerminalBenchHarborRepairProofOptions,
  trial: TerminalBenchHarborRepairProofTrialRef
): TerminalBenchHarborRepairProof["commands"] {
  const evidencePath = options.evidencePath ?? "<official-evidence.json>";
  const proofOut = options.proofOut ?? "<harbor-repair-proof.json>";
  const taskDir = options.taskDir ?? `<task-dir-for-${trial.taskId}>`;
  const repairStore = options.repairStorePath ?? ".omega/bench-repairs.json";
  const repairRunId = options.repairRecord?.id ?? options.repairResult?.id ?? `<repair-run-id-for-${trial.taskId}>`;
  return {
    officialImport: [
      "omega",
      "bench",
      "official-import",
      options.evidence.runDir,
      "--out",
      evidencePath,
      "--json"
    ],
    repair: [
      "omega",
      "bench",
      "repair",
      taskDir,
      "--safe-integrity",
      "--repair-store",
      repairStore,
      "--repair-run-id",
      repairRunId,
      "--checkpoint-store",
      ".omega/bench-repair-checkpoints.json",
      "--snapshot-store",
      ".omega/bench-workspace-snapshots.json",
      "--capture-patch",
      "--json"
    ],
    proof: [
      "omega",
      "bench",
      "harbor-repair-proof",
      evidencePath,
      "--task-id",
      trial.taskId,
      "--repair-store",
      repairStore,
      "--repair-run-id",
      repairRunId,
      "--out",
      proofOut,
      "--check",
      "--json"
    ]
  };
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer for ${field}.`);
  }
  return value;
}

function uniquePhases(values: readonly TerminalBenchLoopPhase[]): TerminalBenchLoopPhase[] {
  const seen = new Set<TerminalBenchLoopPhase>();
  const output: TerminalBenchLoopPhase[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      output.push(value);
    }
  }
  return output;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item as JsonValue)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean))).sort();
}

function uniquePreserveOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    output.push(value);
  }
  return output;
}

function cleanObject<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)).filter((item) => item !== undefined) as T;
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) {
        result[key] = cleanObject(item);
      }
    }
    return result as T;
  }
  return value;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
