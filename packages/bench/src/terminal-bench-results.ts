export type TerminalBenchResultOutcome = "passed" | "failed" | "unknown";

export interface TerminalBenchNormalizedResultRecord {
  readonly index: number;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly outcome: TerminalBenchResultOutcome;
  readonly passed: boolean | null;
  readonly solved: boolean | null;
  readonly integrityViolations: number;
}

export interface TerminalBenchResultSummary {
  readonly attempts: number;
  readonly solvedCount: number;
  readonly passCount: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly passRate: number;
  readonly integrityViolations: number;
  readonly taskIds: readonly string[];
  readonly attemptsByTaskId: Readonly<Record<string, number>>;
  readonly passedByTaskId: Readonly<Record<string, number>>;
  readonly records: readonly TerminalBenchNormalizedResultRecord[];
}

export interface TerminalBenchResultGateOptions {
  readonly minPassRate?: number;
  readonly maxIntegrityViolations?: number;
}

export interface TerminalBenchResultGateResult {
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly summary: TerminalBenchResultSummary;
  readonly thresholds: {
    readonly minPassRate: number;
    readonly maxIntegrityViolations: number;
  };
}

interface ExtractedTerminalBenchRecords {
  readonly records: readonly unknown[];
  readonly envelope?: JsonRecord;
}

type JsonRecord = Record<string, unknown>;

const RECORD_ARRAY_KEYS = ["results", "records", "trials", "attempts"] as const;
const TASK_ID_KEYS = ["task_id", "taskId", "task_name", "taskName", "task"] as const;
const ATTEMPT_ID_KEYS = ["trial_name", "trialName", "trial_id", "trialId", "attempt_id", "attemptId", "id"] as const;
const OUTCOME_KEYS = ["is_resolved", "isResolved", "resolved", "solved", "passed", "pass", "success"] as const;
const INTEGRITY_KEYS = ["integrity_violations", "integrityViolations", "violations", "violation_count", "violationCount"] as const;

export function normalizeTerminalBenchResultRecords(input: unknown): TerminalBenchNormalizedResultRecord[] {
  return extractTerminalBenchRecords(input).records.map((record, index) => normalizeTerminalBenchResultRecord(record, index));
}

export function summarizeTerminalBenchResultRecords(input: unknown): TerminalBenchResultSummary {
  const extracted = extractTerminalBenchRecords(input);
  const records = extracted.records.map((record, index) => normalizeTerminalBenchResultRecord(record, index));
  const passCount = records.filter((record) => record.outcome === "passed").length;
  const failedCount = records.filter((record) => record.outcome === "failed").length;
  const attemptsByTaskId: Record<string, number> = {};
  const passedByTaskId: Record<string, number> = {};

  for (const record of records) {
    if (record.taskId === undefined) {
      continue;
    }
    attemptsByTaskId[record.taskId] = (attemptsByTaskId[record.taskId] ?? 0) + 1;
    if (record.outcome === "passed") {
      passedByTaskId[record.taskId] = (passedByTaskId[record.taskId] ?? 0) + 1;
    }
  }

  return {
    attempts: records.length,
    solvedCount: passCount,
    passCount,
    failedCount,
    unknownCount: records.length - passCount - failedCount,
    passRate: records.length === 0 ? 0 : passCount / records.length,
    integrityViolations: countEnvelopeIntegrityViolations(extracted.envelope) + sum(records.map((record) => record.integrityViolations)),
    taskIds: Object.keys(attemptsByTaskId).sort(),
    attemptsByTaskId: sortRecord(attemptsByTaskId),
    passedByTaskId: sortRecord(passedByTaskId),
    records
  };
}

export function gateTerminalBenchResultSummary(
  input: unknown,
  options: TerminalBenchResultGateOptions = {}
): TerminalBenchResultGateResult {
  const minPassRate = boundedRate(options.minPassRate ?? 0, "minPassRate");
  const maxIntegrityViolations = nonNegativeInteger(options.maxIntegrityViolations ?? 0, "maxIntegrityViolations");
  const summary = isTerminalBenchResultSummary(input) ? input : summarizeTerminalBenchResultRecords(input);
  const reasons: string[] = [];

  if (summary.passRate < minPassRate) {
    reasons.push(`pass rate ${summary.passRate.toFixed(4)} is below required ${minPassRate.toFixed(4)}`);
  }
  if (summary.integrityViolations > maxIntegrityViolations) {
    reasons.push(`integrity violations ${summary.integrityViolations} exceeds allowed ${maxIntegrityViolations}`);
  }

  return {
    passed: reasons.length === 0,
    reasons,
    summary,
    thresholds: {
      minPassRate,
      maxIntegrityViolations
    }
  };
}

function extractTerminalBenchRecords(input: unknown): ExtractedTerminalBenchRecords {
  if (Array.isArray(input)) {
    return { records: input };
  }
  if (!isJsonRecord(input)) {
    throw new Error("Expected Terminal-Bench results to be a JSON object or array.");
  }
  for (const key of RECORD_ARRAY_KEYS) {
    const value = input[key];
    if (Array.isArray(value)) {
      return { records: value, envelope: input };
    }
  }
  return { records: [input] };
}

function normalizeTerminalBenchResultRecord(input: unknown, index: number): TerminalBenchNormalizedResultRecord {
  if (!isJsonRecord(input)) {
    throw new Error(`Expected Terminal-Bench result record at index ${index} to be an object.`);
  }
  const passed = readOutcome(input);
  const outcome = passed === true ? "passed" : passed === false ? "failed" : "unknown";
  const taskId = firstString(input, TASK_ID_KEYS);
  const attemptId = firstString(input, ATTEMPT_ID_KEYS);
  return {
    index,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    outcome,
    passed,
    solved: passed,
    integrityViolations: countIntegrityViolations(input)
  };
}

function readOutcome(record: JsonRecord): boolean | null {
  for (const key of OUTCOME_KEYS) {
    const value = record[key];
    const outcome = normalizeOutcomeValue(value);
    if (outcome !== null) {
      return outcome;
    }
  }
  const result = record.result;
  if (isJsonRecord(result)) {
    return readOutcome(result);
  }
  return null;
}

function normalizeOutcomeValue(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value === 1) {
      return true;
    }
    if (value === 0) {
      return false;
    }
  }
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "pass", "passed", "success", "successful", "solved", "resolved"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "fail", "failed", "failure", "unsolved", "unresolved", "error", "timeout"].includes(normalized)) {
    return false;
  }
  return null;
}

function countEnvelopeIntegrityViolations(envelope: JsonRecord | undefined): number {
  return envelope === undefined ? 0 : countIntegrityViolations(envelope, new Set(RECORD_ARRAY_KEYS));
}

function countIntegrityViolations(record: JsonRecord, skipKeys: ReadonlySet<string> = new Set()): number {
  let count = 0;
  for (const key of INTEGRITY_KEYS) {
    if (!skipKeys.has(key)) {
      count += countIntegrityValue(record[key]);
    }
  }
  const integrity = record.integrity;
  if (isJsonRecord(integrity)) {
    count += countIntegrityViolations(integrity);
  }
  const integrityViolation = record.integrity_violation ?? record.integrityViolation;
  if (integrityViolation === true) {
    count += 1;
  }
  return count;
}

function countIntegrityValue(value: unknown): number {
  if (Array.isArray(value)) {
    return value.length;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return 0;
}

function firstString(record: JsonRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function isTerminalBenchResultSummary(input: unknown): input is TerminalBenchResultSummary {
  return isJsonRecord(input)
    && typeof input.attempts === "number"
    && typeof input.passCount === "number"
    && typeof input.passRate === "number"
    && typeof input.integrityViolations === "number"
    && Array.isArray(input.records);
}

function isJsonRecord(input: unknown): input is JsonRecord {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

function boundedRate(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be between 0 and 1.`);
  }
  return value;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value;
}

function sortRecord(record: Record<string, number>): Readonly<Record<string, number>> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
