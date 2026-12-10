import { createHash } from "node:crypto";
import { sha256TerminalBenchAlphaParityArchive } from "./alpha-parity-receipt-archive.js";

export const TERMINAL_BENCH_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL =
  "omega-alpha-parity-official-grader-handoff/v1" as const;
export const TERMINAL_BENCH_OFFICIAL_HARBOR_RUNTIME_PROTOCOL =
  "omega-terminal-bench-official-harbor-runtime/v1" as const;

const RELEASE_PROTOCOL = "omega-alpha-parity-release-attempt/v1" as const;
const COMPOSITION_PROTOCOL = "omega-alpha-runtime-composition-reference/v1" as const;
const DEFERRAL_AUTHORITY =
  "terminal_bench_official_grader_exact_task_runtime/v1" as const;
const GRADER_AUTHORITY = "harbor_terminal_bench_official_grader" as const;
const SHA256 = /^[a-f0-9]{64}$/u;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const CONTAINER_ID = /^[a-f0-9]{64}$/u;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u;

export interface TerminalBenchAlphaParityOfficialGraderHandoffArchive {
  readonly protocol: typeof TERMINAL_BENCH_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL;
  readonly handoffFingerprint: string;
  readonly release: {
    readonly protocol: typeof RELEASE_PROTOCOL;
    readonly target: "terminal-bench-v2";
    readonly attemptId: string;
    readonly taskId: string;
    readonly taskBindingSha256: string;
  };
  readonly composition: {
    readonly protocol: typeof COMPOSITION_PROTOCOL;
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
  readonly deferral: {
    readonly status: "deferred_to_official_grader";
    readonly authority: typeof DEFERRAL_AUTHORITY;
    readonly executedVerificationStatus: "not-run";
    readonly capability: "isolated_source_dependencies";
  };
  readonly officialGrader: {
    readonly authority: typeof GRADER_AUTHORITY;
    readonly status: "pending";
    readonly runtime: {
      readonly protocol: typeof TERMINAL_BENCH_OFFICIAL_HARBOR_RUNTIME_PROTOCOL;
      readonly trialName: string;
      readonly taskId: string;
      readonly taskBindingSha256: string;
      readonly containerId: string;
      readonly containerName: string;
      readonly imageId: string;
      readonly composeProject: string;
      readonly composeService: "main";
      readonly networkMode: string;
      readonly dockerExecutableSha256: string;
      readonly runtimeBindingSha256: string;
    };
  };
}

export function validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(
  value: unknown,
  options: {
    readonly expectedCodeWorkerRunId?: string;
    readonly expectedReleaseTask?: {
      readonly taskId: string;
      readonly taskBindingSha256: string;
    };
  } = {},
): {
  readonly archive: TerminalBenchAlphaParityOfficialGraderHandoffArchive;
  readonly archiveSha256: string;
} {
  const archive = record(value, "official grader handoff");
  exactKeys(archive, "official grader handoff", [
    "composition",
    "deferral",
    "handoffFingerprint",
    "officialGrader",
    "protocol",
    "release",
    "run",
  ]);
  if (
    archive.protocol !== TERMINAL_BENCH_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL ||
    !sha256(archive.handoffFingerprint)
  ) {
    fail("official grader handoff protocol or fingerprint is invalid");
  }

  const release = record(archive.release, "official grader handoff.release");
  exactKeys(release, "official grader handoff.release", [
    "attemptId", "protocol", "target", "taskBindingSha256", "taskId",
  ]);
  if (
    release.protocol !== RELEASE_PROTOCOL ||
    release.target !== "terminal-bench-v2" ||
    !resourceId(release.attemptId) ||
    !resourceId(release.taskId) ||
    !sha256(release.taskBindingSha256) ||
    (options.expectedReleaseTask !== undefined && (
      release.taskId !== options.expectedReleaseTask.taskId ||
      release.taskBindingSha256 !== options.expectedReleaseTask.taskBindingSha256
    ))
  ) {
    fail("official grader handoff release binding is invalid");
  }

  const composition = record(archive.composition, "official grader handoff.composition");
  exactKeys(composition, "official grader handoff.composition", [
    "compositionFingerprint", "executedVerification", "profileId", "protocol",
  ]);
  const executedVerification = record(
    composition.executedVerification,
    "official grader handoff.composition.executedVerification",
  );
  exactKeys(executedVerification, "official grader handoff.composition.executedVerification", [
    "isolationUnavailable", "verifierImplementationId",
  ]);
  if (
    composition.protocol !== COMPOSITION_PROTOCOL ||
    composition.profileId !== "alpha-parity-v1" ||
    !sha256(composition.compositionFingerprint) ||
    executedVerification.isolationUnavailable !== "block" ||
    !resourceId(executedVerification.verifierImplementationId)
  ) {
    fail("official grader handoff composition is invalid");
  }

  const run = record(archive.run, "official grader handoff.run");
  exactKeys(run, "official grader handoff.run", [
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
    fail("official grader handoff run is invalid");
  }

  const deferral = record(archive.deferral, "official grader handoff.deferral");
  exactKeys(deferral, "official grader handoff.deferral", [
    "authority", "capability", "executedVerificationStatus", "status",
  ]);
  if (
    deferral.authority !== DEFERRAL_AUTHORITY ||
    deferral.status !== "deferred_to_official_grader" ||
    deferral.executedVerificationStatus !== "not-run" ||
    deferral.capability !== "isolated_source_dependencies"
  ) {
    fail("official grader handoff deferral is invalid");
  }

  const officialGrader = record(
    archive.officialGrader,
    "official grader handoff.officialGrader",
  );
  exactKeys(officialGrader, "official grader handoff.officialGrader", [
    "authority", "runtime", "status",
  ]);
  const runtime = record(
    officialGrader.runtime,
    "official grader handoff.officialGrader.runtime",
  );
  exactKeys(runtime, "official grader handoff.officialGrader.runtime", [
    "composeProject",
    "composeService",
    "containerId",
    "containerName",
    "dockerExecutableSha256",
    "imageId",
    "networkMode",
    "protocol",
    "runtimeBindingSha256",
    "taskBindingSha256",
    "taskId",
    "trialName",
  ]);
  if (
    officialGrader.authority !== GRADER_AUTHORITY ||
    officialGrader.status !== "pending" ||
    runtime.protocol !== TERMINAL_BENCH_OFFICIAL_HARBOR_RUNTIME_PROTOCOL ||
    !resourceId(runtime.trialName) ||
    runtime.taskId !== release.taskId ||
    runtime.taskBindingSha256 !== release.taskBindingSha256 ||
    !containerId(runtime.containerId) ||
    !resourceId(runtime.containerName) ||
    !imageId(runtime.imageId) ||
    !resourceId(runtime.composeProject) ||
    runtime.composeService !== "main" ||
    !resourceId(runtime.networkMode) ||
    !sha256(runtime.dockerExecutableSha256) ||
    !sha256(runtime.runtimeBindingSha256)
  ) {
    fail("official grader handoff runtime is invalid");
  }
  const expectedRuntimeBinding = createHash("sha256").update([
    TERMINAL_BENCH_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    runtime.trialName,
    runtime.taskId,
    runtime.taskBindingSha256,
    runtime.containerId,
    runtime.containerName,
    runtime.imageId,
    runtime.composeProject,
    runtime.composeService,
    runtime.networkMode,
    runtime.dockerExecutableSha256,
  ].join("\0"), "utf8").digest("hex");
  if (runtime.runtimeBindingSha256 !== expectedRuntimeBinding) {
    fail("official grader handoff runtime binding is invalid");
  }

  const normalized = archive as unknown as TerminalBenchAlphaParityOfficialGraderHandoffArchive;
  const expectedHandoffFingerprint = sha256TerminalBenchAlphaParityArchive({
    protocol: normalized.protocol,
    release: normalized.release,
    composition: normalized.composition,
    run: normalized.run,
    deferral: normalized.deferral,
    officialGrader: normalized.officialGrader,
  });
  if (normalized.handoffFingerprint !== expectedHandoffFingerprint) {
    fail("official grader handoff fingerprint does not match its body");
  }
  return Object.freeze({
    archive: normalized,
    archiveSha256: sha256TerminalBenchAlphaParityArchive(normalized),
  });
}

function exactKeys(
  value: Record<string, unknown>,
  label: string,
  required: readonly string[],
): void {
  const expected = new Set(required);
  if (
    Object.keys(value).length !== expected.size ||
    Object.keys(value).some((key) => !expected.has(key)) ||
    required.some((key) => !(key in value))
  ) {
    fail(`${label} has an unexpected record shape`);
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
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
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function fail(message: string): never {
  throw new Error(message);
}
