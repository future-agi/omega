import { createHash } from "node:crypto";

export const TERMINAL_BENCH_ALPHA_PARITY_RECEIPT_PROTOCOL =
  "omega-alpha-parity-receipt/v4" as const;
export const TERMINAL_BENCH_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL =
  "omega-alpha-parity-release-attempt/v1" as const;

const SHA256 = /^[a-f0-9]{64}$/u;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const CONTAINER_ID = /^[a-f0-9]{64}$/u;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u;
const EXECUTED_VERIFIER_LABEL = "com.futureagi.omega.executed-verifier";
const EXECUTED_VERIFIER_ATTEMPT_LABEL = "com.futureagi.omega.executed-verifier-attempt";
const EXECUTED_VERIFIER_CONTAINER_LABEL = "com.futureagi.omega.executed-verifier-container";

export interface TerminalBenchAlphaParityReceiptArchive {
  readonly protocol: typeof TERMINAL_BENCH_ALPHA_PARITY_RECEIPT_PROTOCOL;
  readonly receiptFingerprint: string;
  readonly release: {
    readonly protocol: typeof TERMINAL_BENCH_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL;
    readonly target: "terminal-bench-v2";
    readonly attemptId: string;
    /** Canonical benchmark task selected by the release parent. */
    readonly taskId: string;
    /** SHA-256 binding for the exact selected task material. */
    readonly taskBindingSha256: string;
  };
  readonly composition: {
    readonly protocol: "omega-alpha-runtime-composition-reference/v1";
    readonly profileId: "alpha-parity-v1";
    readonly compositionFingerprint: string;
    readonly executedVerification: {
      readonly isolationUnavailable: "block";
      readonly verifierImplementationId: string;
    };
  };
  readonly run: {
    readonly runId: string;
    readonly taskId: string;
    readonly taskAttemptId: string;
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly outcome: "completed";
  };
  readonly verifier: {
    readonly attemptId: string;
    readonly isolation: {
      readonly implementationId: string;
      readonly imageId: string;
      readonly containerId: string;
      readonly attemptNonce: string;
      readonly containerNonce: string;
      readonly labels: Readonly<Record<string, string>>;
      readonly workspaceBindHash: string;
    };
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly outcome: "verified";
    readonly result: {
      readonly status: "verified";
      readonly requirementEvidence: readonly {
        readonly requirement: string;
        readonly status: "verified";
        readonly checkId?: string;
        readonly checkKind?: string;
      }[];
      readonly requirementEvidenceHash: string;
    };
    readonly operations: {
      readonly count: number;
      readonly commandCount: number;
      readonly failedCount: number;
    };
    readonly cleanup: {
      readonly identity: string;
      readonly completedAtMs: number;
      readonly outcome: "completed";
    };
  };
}

export interface ValidatedTerminalBenchAlphaParityReceiptArchive {
  readonly archive: TerminalBenchAlphaParityReceiptArchive;
  /** SHA-256 over the complete canonical archival record, including its receipt fingerprint. */
  readonly archiveSha256: string;
}

/**
 * Validate the one-way code-worker archive at its process boundary. This intentionally accepts
 * JSON, unlike the agent-harness live capability validator, but proves its full v4 shape and
 * cryptographic identities before benchmark code can retain or re-emit it.
 */
export function validateTerminalBenchAlphaParityReceiptArchive(
  value: unknown,
  options: {
    readonly expectedCodeWorkerRunId?: string;
    readonly expectedReleaseTask?: {
      readonly taskId: string;
      readonly taskBindingSha256: string;
    };
  } = {},
): ValidatedTerminalBenchAlphaParityReceiptArchive {
  const archive = record(value, "alpha parity receipt archive");
  exactKeys(archive, "alpha parity receipt archive", [
    "composition", "protocol", "receiptFingerprint", "release", "run", "verifier",
  ]);
  if (archive.protocol !== TERMINAL_BENCH_ALPHA_PARITY_RECEIPT_PROTOCOL) {
    fail("alpha parity receipt archive protocol is unsupported");
  }

  const release = record(archive.release, "alpha parity receipt archive.release");
  exactKeys(release, "alpha parity receipt archive.release", [
    "attemptId", "protocol", "target", "taskBindingSha256", "taskId",
  ]);
  if (
    release.protocol !== TERMINAL_BENCH_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL ||
    release.target !== "terminal-bench-v2" ||
    !resourceId(release.attemptId) ||
    !resourceId(release.taskId) ||
    !sha256(release.taskBindingSha256) ||
    (options.expectedReleaseTask !== undefined && (
      release.taskId !== options.expectedReleaseTask.taskId ||
      release.taskBindingSha256 !== options.expectedReleaseTask.taskBindingSha256
    ))
  ) {
    fail("alpha parity receipt archive release attempt is invalid");
  }

  const composition = record(archive.composition, "alpha parity receipt archive.composition");
  exactKeys(composition, "alpha parity receipt archive.composition", [
    "compositionFingerprint", "executedVerification", "profileId", "protocol",
  ]);
  const executedVerification = record(
    composition.executedVerification,
    "alpha parity receipt archive.composition.executedVerification",
  );
  exactKeys(executedVerification, "alpha parity receipt archive.composition.executedVerification", [
    "isolationUnavailable", "verifierImplementationId",
  ]);
  if (
    composition.protocol !== "omega-alpha-runtime-composition-reference/v1" ||
    composition.profileId !== "alpha-parity-v1" ||
    !sha256(composition.compositionFingerprint) ||
    executedVerification.isolationUnavailable !== "block" ||
    !resourceId(executedVerification.verifierImplementationId)
  ) {
    fail("alpha parity receipt archive composition is invalid");
  }

  const run = record(archive.run, "alpha parity receipt archive.run");
  exactKeys(run, "alpha parity receipt archive.run", [
    "endedAtMs", "outcome", "runId", "startedAtMs", "taskAttemptId", "taskId",
  ]);
  if (
    !resourceId(run.runId) ||
    run.taskId !== release.taskId ||
    !resourceId(run.taskAttemptId) ||
    !timestamp(run.startedAtMs) ||
    !timestamp(run.endedAtMs) ||
    run.startedAtMs > run.endedAtMs ||
    run.outcome !== "completed" ||
    (options.expectedCodeWorkerRunId !== undefined && run.runId !== options.expectedCodeWorkerRunId)
  ) {
    fail("alpha parity receipt archive run is invalid or does not belong to the code-worker result");
  }

  const verifier = record(archive.verifier, "alpha parity receipt archive.verifier");
  exactKeys(verifier, "alpha parity receipt archive.verifier", [
    "attemptId", "cleanup", "endedAtMs", "isolation", "operations", "outcome", "result", "startedAtMs",
  ]);
  const isolation = record(verifier.isolation, "alpha parity receipt archive.verifier.isolation");
  exactKeys(isolation, "alpha parity receipt archive.verifier.isolation", [
    "attemptNonce", "containerId", "containerNonce", "imageId", "implementationId", "labels", "workspaceBindHash",
  ]);
  const labels = record(isolation.labels, "alpha parity receipt archive.verifier.isolation.labels");
  exactKeys(labels, "alpha parity receipt archive.verifier.isolation.labels", [
    EXECUTED_VERIFIER_LABEL, EXECUTED_VERIFIER_ATTEMPT_LABEL, EXECUTED_VERIFIER_CONTAINER_LABEL,
  ]);
  if (
    !resourceId(verifier.attemptId) ||
    !timestamp(verifier.startedAtMs) ||
    !timestamp(verifier.endedAtMs) ||
    verifier.startedAtMs < run.startedAtMs ||
    verifier.startedAtMs > verifier.endedAtMs ||
    verifier.endedAtMs > run.endedAtMs ||
    verifier.outcome !== "verified" ||
    !resourceId(isolation.implementationId) ||
    isolation.implementationId !== executedVerification.verifierImplementationId ||
    !imageId(isolation.imageId) ||
    !containerId(isolation.containerId) ||
    !resourceId(isolation.attemptNonce) ||
    !resourceId(isolation.containerNonce) ||
    verifier.attemptId !== isolation.attemptNonce ||
    labels[EXECUTED_VERIFIER_LABEL] !== "true" ||
    labels[EXECUTED_VERIFIER_ATTEMPT_LABEL] !== isolation.attemptNonce ||
    labels[EXECUTED_VERIFIER_CONTAINER_LABEL] !== isolation.containerNonce ||
    !sha256(isolation.workspaceBindHash)
  ) {
    fail("alpha parity receipt archive verifier isolation is invalid");
  }

  const result = record(verifier.result, "alpha parity receipt archive.verifier.result");
  exactKeys(result, "alpha parity receipt archive.verifier.result", [
    "requirementEvidence", "requirementEvidenceHash", "status",
  ]);
  if (result.status !== "verified" || !Array.isArray(result.requirementEvidence) || result.requirementEvidence.length === 0) {
    fail("alpha parity receipt archive verifier result is invalid");
  }
  for (const [index, evidence] of result.requirementEvidence.entries()) {
    const item = record(evidence, `alpha parity receipt archive.verifier.result.requirementEvidence[${index}]`);
    exactKeys(item, `alpha parity receipt archive.verifier.result.requirementEvidence[${index}]`, ["requirement", "status"], ["checkId", "checkKind"]);
    if (
      typeof item.requirement !== "string" || item.requirement.trim().length === 0 ||
      item.status !== "verified" ||
      (item.checkId !== undefined && !resourceId(item.checkId)) ||
      (item.checkKind !== undefined && !resourceId(item.checkKind))
    ) {
      fail("alpha parity receipt archive requirement evidence is invalid");
    }
  }
  if (
    !sha256(result.requirementEvidenceHash) ||
    result.requirementEvidenceHash !== sha256Canonical(result.requirementEvidence)
  ) {
    fail("alpha parity receipt archive requirement evidence hash is invalid");
  }

  const operations = record(verifier.operations, "alpha parity receipt archive.verifier.operations");
  exactKeys(operations, "alpha parity receipt archive.verifier.operations", ["commandCount", "count", "failedCount"]);
  if (
    !positiveInteger(operations.count) ||
    !nonNegativeInteger(operations.commandCount) ||
    !nonNegativeInteger(operations.failedCount) ||
    operations.commandCount > operations.count ||
    operations.failedCount > operations.count
  ) {
    fail("alpha parity receipt archive verifier operations are invalid");
  }
  const cleanup = record(verifier.cleanup, "alpha parity receipt archive.verifier.cleanup");
  exactKeys(cleanup, "alpha parity receipt archive.verifier.cleanup", ["completedAtMs", "identity", "outcome"]);
  if (
    cleanup.identity !== isolation.containerId ||
    !timestamp(cleanup.completedAtMs) ||
    cleanup.completedAtMs < verifier.startedAtMs ||
    cleanup.completedAtMs > verifier.endedAtMs ||
    cleanup.outcome !== "completed"
  ) {
    fail("alpha parity receipt archive verifier cleanup is invalid");
  }

  if (!sha256(archive.receiptFingerprint)) {
    fail("alpha parity receipt archive fingerprint is invalid");
  }
  const normalized = archive as unknown as TerminalBenchAlphaParityReceiptArchive;
  const expectedReceiptFingerprint = sha256Canonical({
    protocol: normalized.protocol,
    release: normalized.release,
    composition: normalized.composition,
    run: normalized.run,
    verifier: normalized.verifier,
  });
  if (normalized.receiptFingerprint !== expectedReceiptFingerprint) {
    fail("alpha parity receipt archive fingerprint does not match its full receipt body");
  }
  return Object.freeze({ archive: normalized, archiveSha256: sha256Canonical(normalized) });
}

export function sha256TerminalBenchAlphaParityArchive(value: unknown): string {
  return sha256Canonical(value);
}

function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeJson(value, new WeakSet<object>()));
}

function normalizeJson(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("alpha parity receipt archive contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => normalizeJson(entry, seen));
  if (!recordLike(value)) fail("alpha parity receipt archive contains a non-JSON value");
  if (seen.has(value)) fail("alpha parity receipt archive contains a circular value");
  seen.add(value);
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) normalized[key] = normalizeJson(value[key], seen);
  seen.delete(value);
  return normalized;
}

function exactKeys(value: Record<string, unknown>, label: string, required: readonly string[], optional: readonly string[] = []): void {
  const expected = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  if (
    keys.length < required.length ||
    keys.length > expected.size ||
    keys.some((key) => !expected.has(key)) ||
    required.some((key) => !(key in value))
  ) {
    fail(`${label} has an unexpected record shape`);
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!recordLike(value)) fail(`${label} must be an object`);
  return value;
}

function recordLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function resourceId(value: unknown): value is string {
  return typeof value === "string" && RESOURCE_ID.test(value);
}

function imageId(value: unknown): value is string {
  return typeof value === "string" && IMAGE_ID.test(value);
}

function containerId(value: unknown): value is string {
  return typeof value === "string" && CONTAINER_ID.test(value);
}

function timestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
}

function positiveInteger(value: unknown): value is number {
  return timestamp(value) && value > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return timestamp(value);
}

function fail(message: string): never {
  throw new Error(message);
}
