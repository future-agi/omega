import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  validateTerminalBenchAlphaParityOfficialGraderHandoffArchive,
  type TerminalBenchAlphaParityOfficialGraderHandoffArchive
} from "./alpha-parity-official-grader-handoff-archive.js";

export const TERMINAL_BENCH_HOST_HANDOFF_ISSUANCE_PROTOCOL =
  "omega-terminal-bench-host-handoff-issuance/v1" as const;
export const TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME =
  ".omega-official-grader-handoff.json" as const;

const ISSUANCE_ID_PREFIX = "tb_host_handoff_" as const;
const SHA256 = /^[a-f0-9]{64}$/u;
const NONCE = /^[a-f0-9]{64}$/u;
const DECIMAL_INTEGER = /^(0|[1-9][0-9]*)$/u;
const MAX_SIDECAR_BYTES = 2 * 1024 * 1024;

export interface TerminalBenchHostTrialIdentity {
  readonly device: string;
  readonly inode: string;
  readonly ownerUid: number;
}

export interface TerminalBenchHostAuthenticatedHandoffIssuance {
  readonly protocol: typeof TERMINAL_BENCH_HOST_HANDOFF_ISSUANCE_PROTOCOL;
  readonly issuanceId: `${typeof ISSUANCE_ID_PREFIX}${string}`;
  readonly contentSha256: string;
  readonly body: {
    readonly issuedAtMs: number;
    readonly nonce: string;
    readonly hostTrial: TerminalBenchHostTrialIdentity;
    readonly expected: {
      readonly release: {
        readonly taskId: string;
        readonly taskBindingSha256: string;
        readonly attemptId: string;
      };
      readonly codeWorkerRun: {
        readonly runId: string;
        readonly taskAttemptId: string;
      };
      readonly trialName: string;
      readonly runtime: TerminalBenchAlphaParityOfficialGraderHandoffArchive["officialGrader"]["runtime"];
    };
    readonly handoffSha256: string;
    readonly handoff: TerminalBenchAlphaParityOfficialGraderHandoffArchive;
  };
}

export interface TerminalBenchHostAuthenticatedHandoff {
  readonly issuance: TerminalBenchHostAuthenticatedHandoffIssuance;
  readonly archive: TerminalBenchAlphaParityOfficialGraderHandoffArchive;
  readonly sidecarPath: string;
}

export function createTerminalBenchHostAuthenticatedHandoffIssuance(input: {
  readonly handoff: unknown;
  readonly hostTrial: TerminalBenchHostTrialIdentity;
  readonly issuedAtMs: number;
  readonly nonce: string;
}): TerminalBenchHostAuthenticatedHandoffIssuance {
  const validated = validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(
    input.handoff
  );
  const archive = validated.archive;
  const body = {
    issuedAtMs: input.issuedAtMs,
    nonce: input.nonce,
    hostTrial: input.hostTrial,
    expected: {
      release: {
        taskId: archive.release.taskId,
        taskBindingSha256: archive.release.taskBindingSha256,
        attemptId: archive.release.attemptId
      },
      codeWorkerRun: {
        runId: archive.run.runId,
        taskAttemptId: archive.run.taskAttemptId
      },
      trialName: archive.officialGrader.runtime.trialName,
      runtime: archive.officialGrader.runtime
    },
    handoffSha256: sha256CanonicalJson(archive),
    handoff: archive
  } as const;
  const contentSha256 = sha256CanonicalJson(body);
  return Object.freeze({
    protocol: TERMINAL_BENCH_HOST_HANDOFF_ISSUANCE_PROTOCOL,
    issuanceId: `${ISSUANCE_ID_PREFIX}${contentSha256}`,
    contentSha256,
    body
  });
}

export async function readOptionalTerminalBenchHostAuthenticatedHandoff(input: {
  readonly trialDir: string;
  readonly expectedTrialName: string;
  readonly expectedReleaseTask: {
    readonly taskId: string;
    readonly taskBindingSha256: string;
  };
}): Promise<TerminalBenchHostAuthenticatedHandoff | undefined> {
  const sidecarPath = `${input.trialDir}/${TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME}`;
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("Host-authenticated handoff validation requires an OS user identity.");
  }
  const trialMetadata = await lstat(input.trialDir, { bigint: true });
  if (trialMetadata.isSymbolicLink() || !trialMetadata.isDirectory()) {
    throw new Error(`Host-authenticated handoff trial path is not a regular directory: ${input.trialDir}`);
  }
  if (Number(trialMetadata.uid) !== uid) {
    throw new Error(`Host-authenticated handoff trial directory has another owner: ${input.trialDir}`);
  }

  let handle;
  try {
    handle = await open(sidecarPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw new Error(`Could not open host-authenticated handoff sidecar: ${sidecarPath}`, {
      cause: error
    });
  }

  try {
    const before = await handle.stat({ bigint: true });
    assertTrustedSidecarMetadata(before, uid, sidecarPath);
    if (before.size > BigInt(MAX_SIDECAR_BYTES)) {
      throw new Error(`Host-authenticated handoff sidecar exceeds its size limit: ${sidecarPath}`);
    }
    const content = await handle.readFile("utf8");
    const after = await handle.stat({ bigint: true });
    if (!sameFileIdentity(before, after)) {
      throw new Error(`Host-authenticated handoff sidecar changed while it was read: ${sidecarPath}`);
    }
    const pathMetadata = await lstat(sidecarPath, { bigint: true });
    if (
      pathMetadata.isSymbolicLink() ||
      !pathMetadata.isFile() ||
      !sameFileIdentity(before, pathMetadata)
    ) {
      throw new Error(`Host-authenticated handoff sidecar path changed while it was read: ${sidecarPath}`);
    }
    const issuance = parseTerminalBenchHostAuthenticatedHandoffIssuance(content);
    assertHostTrialIdentity(issuance.body.hostTrial, trialMetadata, uid, sidecarPath);

    const expectedRunId = issuance.body.expected.codeWorkerRun.runId;
    const validated = validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(
      issuance.body.handoff,
      {
        expectedCodeWorkerRunId: expectedRunId,
        expectedReleaseTask: input.expectedReleaseTask
      }
    );
    const archive = validated.archive;
    if (
      issuance.body.expected.release.taskId !== input.expectedReleaseTask.taskId ||
      issuance.body.expected.release.taskBindingSha256 !==
        input.expectedReleaseTask.taskBindingSha256 ||
      issuance.body.expected.release.attemptId !== archive.release.attemptId ||
      issuance.body.expected.codeWorkerRun.taskAttemptId !== archive.run.taskAttemptId ||
      issuance.body.expected.trialName !== input.expectedTrialName ||
      archive.officialGrader.runtime.trialName !== input.expectedTrialName ||
      issuance.body.handoffSha256 !== sha256CanonicalJson(archive) ||
      !isDeepStrictEqual(
        issuance.body.expected.runtime,
        archive.officialGrader.runtime
      )
    ) {
      throw new Error(
        `Host-authenticated handoff does not match its expected release, run, trial, or runtime identity: ${sidecarPath}`
      );
    }
    return Object.freeze({
      issuance,
      archive,
      sidecarPath
    });
  } finally {
    await handle.close();
  }
}

function parseTerminalBenchHostAuthenticatedHandoffIssuance(
  content: string
): TerminalBenchHostAuthenticatedHandoffIssuance {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    throw new Error("Host-authenticated handoff sidecar is not valid JSON.", { cause: error });
  }
  const issuance = record(parsed, "host handoff issuance");
  exactKeys(issuance, "host handoff issuance", [
    "body",
    "contentSha256",
    "issuanceId",
    "protocol"
  ]);
  const body = record(issuance.body, "host handoff issuance body");
  exactKeys(body, "host handoff issuance body", [
    "expected",
    "handoff",
    "handoffSha256",
    "hostTrial",
    "issuedAtMs",
    "nonce"
  ]);
  const hostTrial = record(body.hostTrial, "host handoff host trial");
  exactKeys(hostTrial, "host handoff host trial", ["device", "inode", "ownerUid"]);
  const expected = record(body.expected, "host handoff expected identity");
  exactKeys(expected, "host handoff expected identity", [
    "codeWorkerRun",
    "release",
    "runtime",
    "trialName"
  ]);
  const release = record(expected.release, "host handoff expected release");
  exactKeys(release, "host handoff expected release", [
    "attemptId",
    "taskBindingSha256",
    "taskId"
  ]);
  const codeWorkerRun = record(expected.codeWorkerRun, "host handoff expected code-worker run");
  exactKeys(codeWorkerRun, "host handoff expected code-worker run", [
    "runId",
    "taskAttemptId"
  ]);
  const runtime = record(expected.runtime, "host handoff expected runtime");
  exactKeys(runtime, "host handoff expected runtime", [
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
    "trialName"
  ]);
  if (
    issuance.protocol !== TERMINAL_BENCH_HOST_HANDOFF_ISSUANCE_PROTOCOL ||
    !sha256(issuance.contentSha256) ||
    issuance.issuanceId !== `${ISSUANCE_ID_PREFIX}${issuance.contentSha256}` ||
    issuance.contentSha256 !== sha256CanonicalJson(body) ||
    !Number.isSafeInteger(body.issuedAtMs) ||
    (body.issuedAtMs as number) <= 0 ||
    typeof body.nonce !== "string" ||
    !NONCE.test(body.nonce) ||
    typeof body.handoffSha256 !== "string" ||
    !sha256(body.handoffSha256) ||
    !decimalInteger(hostTrial.device) ||
    !decimalInteger(hostTrial.inode) ||
    !Number.isSafeInteger(hostTrial.ownerUid) ||
    (hostTrial.ownerUid as number) < 0 ||
    !nonEmptyString(release.taskId) ||
    !sha256(release.taskBindingSha256) ||
    !nonEmptyString(release.attemptId) ||
    !nonEmptyString(codeWorkerRun.runId) ||
    !nonEmptyString(codeWorkerRun.taskAttemptId) ||
    !nonEmptyString(expected.trialName)
  ) {
    throw new Error("Host-authenticated handoff issuance is invalid.");
  }
  return issuance as unknown as TerminalBenchHostAuthenticatedHandoffIssuance;
}

function assertTrustedSidecarMetadata(
  metadata: BigIntStats,
  uid: number,
  sidecarPath: string
): void {
  if (
    !metadata.isFile() ||
    Number(metadata.uid) !== uid ||
    Number(metadata.mode & BigInt(0o777)) !== 0o600 ||
    metadata.nlink !== 1n
  ) {
    throw new Error(
      `Host-authenticated handoff sidecar must be a parent-owned 0600 single-link file: ${sidecarPath}`
    );
  }
}

function assertHostTrialIdentity(
  expected: TerminalBenchHostTrialIdentity,
  actual: BigIntStats,
  uid: number,
  sidecarPath: string
): void {
  if (
    expected.device !== String(actual.dev) ||
    expected.inode !== String(actual.ino) ||
    expected.ownerUid !== uid
  ) {
    throw new Error(
      `Host-authenticated handoff sidecar was replayed into another trial directory: ${sidecarPath}`
    );
  }
}

function sameFileIdentity(
  left: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly nlink: bigint;
  },
  right: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly nlink: bigint;
  }
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.nlink === right.nlink
  );
}

function sha256CanonicalJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(sortJson(value)), "utf8").digest("hex");
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortJson(item)])
    );
  }
  return value;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  label: string,
  required: readonly string[]
): void {
  const expected = new Set(required);
  if (
    Object.keys(value).length !== expected.size ||
    Object.keys(value).some((key) => !expected.has(key)) ||
    required.some((key) => !(key in value))
  ) {
    throw new Error(`${label} has an unexpected record shape`);
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function decimalInteger(value: unknown): value is string {
  return typeof value === "string" && DECIMAL_INTEGER.test(value);
}

function isMissingFileError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}
