import { createHash } from "node:crypto";
import path from "node:path";
import { nowIso, type JsonObject, type JsonValue } from "@omega/core";
import type {
  TerminalBenchOfficialRunManifest,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunExecutionReceipt,
  TerminalBenchOfficialRunExecutionReceiptLineage,
  TerminalBenchOfficialRunExecutionReceiptInput
} from "./types.js";

export const OMEGA_TERMINAL_BENCH_OFFICIAL_RUN_EXECUTION_RECEIPT_PROTOCOL =
  "omega-terminal-bench-official-run-execution-receipt/v0" as const;

export function createTerminalBenchOfficialRunExecutionReceipt(
  input: TerminalBenchOfficialRunExecutionReceiptInput
): TerminalBenchOfficialRunExecutionReceipt {
  if (input.previousReceipt !== undefined) {
    assertTerminalBenchOfficialRunExecutionReceiptMatches(input.previousReceipt, {
      manifest: input.manifest,
      ...(input.expectedRunDir !== undefined ? { expectedRunDir: input.expectedRunDir } : {})
    });
  }
  const durationMs = Math.max(0, Date.parse(input.endedAt) - Date.parse(input.startedAt));
  const imported = input.evidence !== undefined;
  const importAttempted = input.importAttempted === true || imported;
  const evidenceDisposition = terminalBenchOfficialRunEvidenceDisposition(input.evidence);
  const parityRequired = manifestRequiresAgentParity(input.manifest);
  const parityStatus = input.evidence?.summary.agentParityStatus ?? (parityRequired ? "missing" : "not_requested");
  const executionStatus = input.exitCode === 0 ? "completed" as const : "failed" as const;
  const command = redactTerminalBenchOfficialCommand(input.command ?? input.manifest.command);
  const lineage = input.previousReceipt !== undefined
    ? receiptLineageFromParent(input.previousReceipt)
    : undefined;
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_RUN_EXECUTION_RECEIPT_PROTOCOL,
    createdAt: nowIso(),
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationMs,
    // `status` is the runner execution outcome. Official grading is recorded
    // separately below, so a completed runner is never conflated with a pass.
    status: executionStatus === "completed" ? "succeeded" as const : "failed" as const,
    exitCode: input.exitCode,
    manifestId: input.manifest.id,
    command,
    displayCommand: command.map(shellQuote).join(" "),
    runnerEnvKeys: envKeys(input.manifest.runnerEnv),
    agentEnvKeys: envKeys(input.manifest.agentEnv),
    verifierEnvKeys: envKeys(input.manifest.verifierEnv),
    expectedRunDir: input.expectedRunDir,
    evidenceId: input.evidence?.id,
    evidencePath: input.evidencePath,
    evalResultPath: input.evalResultPath,
    dashboardPath: input.dashboardPath,
    lineage,
    integrity: {
      officialHarness: true,
      benchmarkPrivate: true,
      commandEnvRedacted: true,
      rawRunnerOutputCaptured: false,
      importAttempted,
      imported,
      runKind: input.manifest.integrity.runKind,
      leaderboardCompatible: input.manifest.integrity.leaderboardCompatible,
      datasetPinned: input.manifest.integrity.datasetPinned,
      agentParity: {
        required: parityRequired,
        status: parityStatus
      },
      antiLeakNotes: [
        "Receipt stores the official command and environment keys only; environment values and runner output stay out of the artifact.",
        "Receipt is benchmark-private until paired evidence, gate, and submission artifacts are reviewed.",
        "A non-zero exit still gets a receipt so failed benchmark attempts are auditable instead of terminal-only state.",
        "Receipt execution completion and official grading are recorded separately; a successful execution is not a grader pass."
      ]
    },
    metadata: cleanObject({
      ...(input.metadata ?? {}),
      execution: { status: executionStatus },
      grading: { status: evidenceDisposition ?? "not_imported", agentParityStatus: parityStatus }
    })
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    id: `tb_official_run_receipt_${fingerprint.slice(0, 16)}`
  }) as unknown as TerminalBenchOfficialRunExecutionReceipt;
}

export function terminalBenchOfficialRunExecutionReceiptToJson(
  receipt: TerminalBenchOfficialRunExecutionReceipt
): JsonObject {
  return cleanObject(receipt) as unknown as JsonObject;
}

export function parseTerminalBenchOfficialRunExecutionReceiptArtifact(
  raw: unknown,
  label = "Terminal-Bench official run execution receipt"
): TerminalBenchOfficialRunExecutionReceipt {
  if (!isJsonObject(raw)) {
    throw new Error(`Official run receipt must be an object: ${label}`);
  }
  const integrity = raw.integrity;
  if (
    raw.protocol !== OMEGA_TERMINAL_BENCH_OFFICIAL_RUN_EXECUTION_RECEIPT_PROTOCOL ||
    !nonEmptyString(raw.id) ||
    !nonEmptyString(raw.createdAt) ||
    !nonEmptyString(raw.startedAt) ||
    !nonEmptyString(raw.endedAt) ||
    typeof raw.durationMs !== "number" ||
    !Number.isFinite(raw.durationMs) ||
    raw.durationMs < 0 ||
    !nonEmptyString(raw.manifestId) ||
    (raw.status !== "succeeded" && raw.status !== "failed") ||
    !Number.isInteger(raw.exitCode) ||
    (raw.status === "succeeded" && raw.exitCode !== 0) ||
    !isStringArray(raw.command) ||
    typeof raw.displayCommand !== "string" ||
    !isStringArray(raw.runnerEnvKeys) ||
    !isStringArray(raw.agentEnvKeys) ||
    !isStringArray(raw.verifierEnvKeys) ||
    !optionalString(raw.expectedRunDir) ||
    !optionalString(raw.evidenceId) ||
    !optionalString(raw.evidencePath) ||
    !optionalString(raw.evalResultPath) ||
    !optionalString(raw.dashboardPath) ||
    !isJsonObject(integrity) ||
    integrity.officialHarness !== true ||
    integrity.benchmarkPrivate !== true ||
    integrity.commandEnvRedacted !== true ||
    integrity.rawRunnerOutputCaptured !== false ||
    typeof integrity.importAttempted !== "boolean" ||
    typeof integrity.imported !== "boolean" ||
    (integrity.imported === true && integrity.importAttempted !== true) ||
    !OFFICIAL_RUN_KINDS.has(String(integrity.runKind)) ||
    typeof integrity.leaderboardCompatible !== "boolean" ||
    typeof integrity.datasetPinned !== "boolean" ||
    !isStringArray(integrity.antiLeakNotes) ||
    (integrity.agentParity !== undefined && (
      !isJsonObject(integrity.agentParity) ||
      typeof integrity.agentParity.required !== "boolean" ||
      !AGENT_PARITY_STATUSES.has(String(integrity.agentParity.status))
    )) ||
    (raw.metadata !== undefined && !isJsonObject(raw.metadata))
  ) {
    throw new Error(`Official run receipt is malformed or uses an unsupported protocol: ${label}`);
  }
  const receipt = raw as unknown as TerminalBenchOfficialRunExecutionReceipt;
  validateReceiptLineage(receipt);
  return receipt;
}

export function terminalBenchOfficialRunEvidenceDisposition(
  evidence: TerminalBenchOfficialRunEvidence | undefined
): "passed" | "failed" | "timeout_failure" | "ungraded" | undefined {
  if (evidence === undefined) {
    return undefined;
  }
  if (evidence.summary.agentParityStatus === "failed") {
    return "failed";
  }
  const timeoutFailure =
    Object.keys(evidence.summary.failureModeCounts).some((mode) => /timeout/i.test(mode)) ||
    evidence.trials.some((trial) => /timeout/i.test(trial.failureMode)) ||
    evidence.trials.some((trial) => (trial.bridgeProgress?.attemptTimeouts ?? 0) > 0);
  if (timeoutFailure) {
    return "timeout_failure";
  }
  if (evidence.trials.length === 0 || evidence.trials.some((trial) => trial.isResolved === null)) {
    return "ungraded";
  }
  return evidence.trials.every((trial) => trial.isResolved === true) ? "passed" : "failed";
}

export function assertTerminalBenchOfficialRunExecutionReceiptMatches(
  receipt: TerminalBenchOfficialRunExecutionReceipt,
  input: {
    readonly manifest: TerminalBenchOfficialRunManifest;
    readonly expectedRunDir?: string;
  }
): void {
  validateReceiptLineage(receipt);
  const mismatches: string[] = [];
  if (receipt.manifestId !== input.manifest.id) {
    mismatches.push("manifestId");
  }
  if (
    receipt.expectedRunDir !== undefined &&
    input.expectedRunDir !== undefined &&
    path.resolve(receipt.expectedRunDir) !== path.resolve(input.expectedRunDir)
  ) {
    mismatches.push("expectedRunDir");
  }
  if (mismatches.length > 0) {
    throw new Error(`Official run receipt does not match the resume target: ${mismatches.join(", ")}.`);
  }
}

export function redactTerminalBenchOfficialRunManifestSecrets(
  manifest: TerminalBenchOfficialRunManifest
): TerminalBenchOfficialRunManifest {
  const args = redactTerminalBenchOfficialCommand(manifest.args);
  const command = redactTerminalBenchOfficialCommand(manifest.command);
  return cleanObject({
    ...manifest,
    args,
    command,
    displayCommand: command.map(shellQuote).join(" "),
    agentKwargs: manifest.agentKwargs?.map(redactAssignment),
    runnerEnv: manifest.runnerEnv?.map(redactAssignment),
    agentEnv: manifest.agentEnv?.map(redactAssignment),
    verifierEnv: manifest.verifierEnv?.map(redactAssignment)
  }) as TerminalBenchOfficialRunManifest;
}

export function redactTerminalBenchOfficialCommand(command: readonly string[]): string[] {
  const redacted: string[] = [];
  for (let index = 0; index < command.length; index += 1) {
    const value = command[index]!;
    redacted.push(sensitiveAssignment(value) ? redactAssignment(value) : value);
    const next = command[index + 1];
    if (next === undefined) {
      continue;
    }
    if (ENV_ASSIGNMENT_FLAGS.has(value) || AGENT_KWARG_FLAGS.has(value)) {
      redacted.push(redactAssignment(next));
      index += 1;
      continue;
    }
    if (sensitiveOption(value)) {
      redacted.push("<redacted>");
      index += 1;
    }
  }
  return redacted;
}

const ENV_ASSIGNMENT_FLAGS = new Set([
  "--agent-env",
  "--ae",
  "--verifier-env",
  "--ve",
  "--runner-env"
]);
const AGENT_KWARG_FLAGS = new Set(["--agent-kwarg", "--ak", "--plugin-kwarg", "--pk"]);
const OFFICIAL_RUN_KINDS = new Set(["leaderboard", "public-subset", "local-dataset", "custom"]);
const AGENT_PARITY_STATUSES = new Set(["not_requested", "passed", "failed", "missing"]);

function manifestRequiresAgentParity(manifest: TerminalBenchOfficialRunManifest): boolean {
  return manifest.agentKwargs?.some((entry) => /^omega_agent_parity\s*=\s*1\s*$/.test(entry)) === true;
}

function receiptLineageFromParent(
  parent: TerminalBenchOfficialRunExecutionReceipt
): TerminalBenchOfficialRunExecutionReceiptLineage {
  const ancestorReceiptIds = [
    ...(parent.lineage?.ancestorReceiptIds ?? []),
    parent.id
  ];
  return {
    rootReceiptId: parent.lineage?.rootReceiptId ?? parent.id,
    parentReceiptId: parent.id,
    ancestorReceiptIds,
    resumeDepth: ancestorReceiptIds.length
  };
}

function validateReceiptLineage(receipt: TerminalBenchOfficialRunExecutionReceipt): void {
  const lineage = receipt.lineage;
  if (lineage === undefined) {
    return;
  }
  if (!isJsonObject(lineage)) {
    throw new Error(`Official run receipt has invalid lineage: ${receipt.id}.`);
  }
  const ancestors = lineage.ancestorReceiptIds;
  const valid =
    Array.isArray(ancestors) &&
    ancestors.length > 0 &&
    ancestors.every((id) => typeof id === "string" && id.length > 0) &&
    new Set(ancestors).size === ancestors.length &&
    !ancestors.includes(receipt.id) &&
    lineage.rootReceiptId === ancestors[0] &&
    lineage.parentReceiptId === ancestors[ancestors.length - 1] &&
    Number.isInteger(lineage.resumeDepth) &&
    lineage.resumeDepth === ancestors.length;
  if (!valid) {
    throw new Error(`Official run receipt has invalid lineage: ${receipt.id}.`);
  }
}

function redactAssignment(value: string): string {
  const separator = value.indexOf("=");
  return separator <= 0 ? value : `${value.slice(0, separator)}=<redacted>`;
}

function sensitiveAssignment(value: string): boolean {
  const separator = value.indexOf("=");
  if (separator <= 0) {
    return false;
  }
  const key = value.slice(0, separator).replace(/^-+/, "").replace(/-/g, "_").toLowerCase();
  return sensitiveName(key) && !/(?:_env|_file|_path|_name)$/.test(key);
}

function sensitiveOption(value: string): boolean {
  if (!value.startsWith("-")) {
    return false;
  }
  const key = value.replace(/^-+/, "").replace(/-/g, "_").toLowerCase();
  return sensitiveName(key) && !/(?:_env|_file|_path|_name)$/.test(key);
}

function sensitiveName(value: string): boolean {
  return /(?:^|_)(?:api_?key|token|secret|password|credentials?|authorization|auth)(?:$|_)/i.test(value);
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function envKeys(entries: readonly string[] | undefined): string[] {
  return uniqueSorted((entries ?? []).map((entry) => {
    const separator = entry.indexOf("=");
    return separator <= 0 ? entry : entry.slice(0, separator);
  }));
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

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean))).sort();
}
