import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import {
  lstat,
  open,
  opendir,
  realpath,
  type FileHandle
} from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

/**
 * @deprecated These names are retained for source compatibility only. This
 * module cannot produce values that authorize either variable.
 */
export const OMEGA_TERMINAL_BENCH_RELEASE_TASK_ID_ENV =
  "TUI_SIM_RELEASE_TASK_ID" as const;
/** @deprecated See OMEGA_TERMINAL_BENCH_RELEASE_TASK_ID_ENV. */
export const OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV =
  "TUI_SIM_RELEASE_TASK_BINDING_SHA256" as const;
/** @deprecated Caller-controlled capture cannot issue this protocol. */
export const OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_PROTOCOL =
  "omega-terminal-bench-release-task-binding/v1" as const;
export const OMEGA_TERMINAL_BENCH_MATERIAL_TASK_FINGERPRINT_ALGORITHM =
  "material-execution-v2" as const;
export const OMEGA_TERMINAL_BENCH_UNATTESTED_SNAPSHOT_PROTOCOL =
  "omega-terminal-bench-unattested-task-snapshot/v1" as const;
export const OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS = Object.freeze({
  maxDepth: 16,
  maxDirectories: 512,
  maxEntries: 1024,
  maxFiles: 512,
  maxFileBytes: 16 * 1024 * 1024,
  maxAggregateBytes: 64 * 1024 * 1024
});

const TERMINAL_BENCH_DATASET_VERSION = "2.1";
const TERMINAL_BENCH_RUNTIME = "terminal-bench-2-1-task-runtime/v1";
const TERMINAL_BENCH_TESTS_KIND = "terminal-bench-2-1-tests/v1";
const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,80}$/;
const BARE_TOML_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const TOML_SECTION_PATTERN =
  /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const STRICT_UTF8 = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true
});

export interface TerminalBenchUnattestedSnapshotFile {
  readonly path: string;
  readonly type: "regular";
  readonly mode: number;
  readonly size: number;
  readonly sha256: string;
  readonly contentBase64: string;
}

export interface TerminalBenchUnattestedTaskSnapshot {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_UNATTESTED_SNAPSHOT_PROTOCOL;
  readonly trust: "unattested";
  readonly executionEligible: false;
  readonly authorization: {
    readonly status: "absent";
    readonly campaignId: null;
    readonly surface: null;
    readonly authorizationReceiptSha256: null;
  };
  readonly pathSafety: {
    readonly status: "snapshot-only";
    readonly nativeOpenatBinding: false;
    readonly executionPathReusePermitted: false;
  };
  readonly datasetVersion: typeof TERMINAL_BENCH_DATASET_VERSION;
  readonly taskId: string;
  readonly contentSha256: string;
  readonly materialSnapshotSha256: string;
  readonly testsSnapshotSha256: string;
  readonly snapshotSha256: string;
  readonly instruction: string;
  readonly taskContract: {
    readonly dockerImage: string;
    readonly verifierTimeoutSec: number;
  };
  readonly files: readonly TerminalBenchUnattestedSnapshotFile[];
}

export interface TerminalBenchTaskCaptureInput {
  readonly datasetPath: string;
  readonly datasetVersion: string;
  readonly taskId: string;
}

/**
 * @deprecated What createTerminalBenchReleaseTaskBinding returns: a legacy compatibility
 * hash of one task, not release authority. Use captureUnattestedTerminalBenchTaskSnapshot
 * for local diagnostics.
 */
export interface TerminalBenchReleaseTaskBinding {
  readonly taskId: string;
  readonly contentSha256: string;
  readonly materialTaskSha256: string;
  readonly taskBindingSha256: string;
}

interface CapturedSourceFile {
  readonly path: string;
  readonly type: "regular";
  readonly mode: number;
  readonly size: number;
  readonly sha256: string;
  readonly bytes: Buffer;
}

interface HeldDirectory {
  readonly path: string;
  readonly identity: BigIntStats;
  readonly handle: FileHandle;
}

interface CaptureBudget {
  discoveredDirectories: number;
  discoveredEntries: number;
  discoveredFiles: number;
  capturedBytes: bigint;
}

/**
 * Derive the compatibility hash used by the legacy alpha-parity simulation.
 * This is not Final-50 release authority: the Final-50 runtime accepts only its
 * separately validated signed freeze and native-supervisor execution receipt.
 *
 * @deprecated Use captureUnattestedTerminalBenchTaskSnapshot for local
 * diagnostics. New release code must use the trusted signed-freeze launcher.
 */
export async function createTerminalBenchReleaseTaskBinding(
  input: TerminalBenchTaskCaptureInput
): Promise<TerminalBenchReleaseTaskBinding> {
  const snapshot = await captureUnattestedTerminalBenchTaskSnapshot(input);
  const materialTaskSha256 = sha256Hex(canonicalJson({
    evaluator: {
      contentSha256: snapshot.contentSha256,
      dockerImage: snapshot.taskContract.dockerImage,
      kind: TERMINAL_BENCH_TESTS_KIND,
      verifierTimeoutSec: snapshot.taskContract.verifierTimeoutSec
    },
    expectedOutcome: null,
    fixture: null,
    initialState: null,
    oracle: null,
    prompt: snapshot.instruction,
    runtime: TERMINAL_BENCH_RUNTIME
  }));
  const taskBindingSha256 = sha256Hex(Buffer.from([
    OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_PROTOCOL,
    snapshot.taskId,
    snapshot.contentSha256,
    materialTaskSha256
  ].join("\0"), "utf8"));

  return Object.freeze({
    taskId: snapshot.taskId,
    contentSha256: snapshot.contentSha256,
    materialTaskSha256,
    taskBindingSha256
  });
}

/**
 * Capture a detached, immutable diagnostic snapshot of caller-controlled task
 * material. This output is deliberately not a release binding or authorization.
 */
export async function captureUnattestedTerminalBenchTaskSnapshot(
  rawInput: TerminalBenchTaskCaptureInput
): Promise<TerminalBenchUnattestedTaskSnapshot> {
  const input = snapshotCaptureInput(rawInput);
  if (input.datasetVersion !== TERMINAL_BENCH_DATASET_VERSION) {
    throw new Error(
      `Terminal-Bench unattested capture requires dataset version ${TERMINAL_BENCH_DATASET_VERSION}.`
    );
  }
  if (!TASK_ID_PATTERN.test(input.taskId)) {
    throw new Error(
      `Terminal-Bench unattested capture has an invalid task id: ${input.taskId}`
    );
  }
  assertPosixDirectoryCaptureSupport();

  const requestedDatasetRoot = path.resolve(input.datasetPath);
  const canonicalDatasetRoot = await realpath(requestedDatasetRoot);
  const taskRoot = path.join(canonicalDatasetRoot, input.taskId);
  if (path.dirname(taskRoot) !== canonicalDatasetRoot) {
    throw new Error("Terminal-Bench unattested task escaped the dataset root.");
  }

  const heldDirectories: HeldDirectory[] = [];
  const budget: CaptureBudget = {
    discoveredDirectories: 0,
    discoveredEntries: 0,
    discoveredFiles: 2,
    capturedBytes: 0n
  };
  let snapshot: TerminalBenchUnattestedTaskSnapshot | undefined;
  try {
    for (const ancestor of absoluteDirectoryChain(canonicalDatasetRoot)) {
      heldDirectories.push(await holdDirectory(ancestor, `dataset ancestor ${ancestor}`));
    }
    heldDirectories.push(await holdDirectory(taskRoot, "task root"));

    const testsRoot = path.join(taskRoot, "tests");
    const testFiles = await listRegularFiles(
      testsRoot,
      "",
      0,
      budget,
      heldDirectories
    );
    if (!testFiles.includes("test.sh")) {
      throw new Error(
        `Terminal-Bench unattested capture has no tests/test.sh: ${input.taskId}`
      );
    }

    const relativePaths = [
      "instruction.md",
      "task.toml",
      ...testFiles.map((relativePath) => `tests/${relativePath}`)
    ];
    if (relativePaths.length > OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFiles) {
      throw new Error(
        `Terminal-Bench unattested capture exceeds the ${OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFiles}-file limit.`
      );
    }

    const sourceFiles: CapturedSourceFile[] = [];
    for (const relativePath of relativePaths) {
      sourceFiles.push(await captureRegularFile(
        path.join(taskRoot, relativePath),
        relativePath,
        budget
      ));
    }

    await revalidateHeldDirectories(heldDirectories);
    if (await realpath(requestedDatasetRoot) !== canonicalDatasetRoot) {
      throw new Error(
        "Terminal-Bench unattested dataset root changed while its snapshot was captured."
      );
    }

    const instructionFile = requiredCapturedFile(sourceFiles, "instruction.md");
    const taskTomlFile = requiredCapturedFile(sourceFiles, "task.toml");
    const instruction = decodeUtf8(instructionFile.bytes, "instruction.md").trim();
    if (instruction.length === 0) {
      throw new Error(
        `Terminal-Bench unattested capture has an empty instruction.md: ${input.taskId}`
      );
    }
    const taskContract = parseTerminalBenchTaskToml(
      decodeUtf8(taskTomlFile.bytes, "task.toml")
    );
    const contentManifest = sourceFiles
      .map((file) => `${file.path}\n${file.sha256}\n`)
      .join("");
    const contentSha256 = sha256Hex(contentManifest);
    const materialSnapshotSha256 = materialIdentityDigest(
      "terminal-bench-2.1/material-snapshot/v1",
      sourceFiles
    );
    const testsSnapshotSha256 = materialIdentityDigest(
      "terminal-bench-2.1/tests-snapshot/v1",
      sourceFiles.filter((file) => file.path.startsWith("tests/"))
    );
    const files = Object.freeze(sourceFiles.map((file) => Object.freeze({
      path: file.path,
      type: file.type,
      mode: file.mode,
      size: file.size,
      sha256: file.sha256,
      contentBase64: file.bytes.toString("base64")
    })));
    const snapshotSha256 = sha256Hex(canonicalJson({
      datasetVersion: TERMINAL_BENCH_DATASET_VERSION,
      files: files.map(({ contentBase64: _contentBase64, ...descriptor }) => descriptor),
      protocol: OMEGA_TERMINAL_BENCH_UNATTESTED_SNAPSHOT_PROTOCOL,
      taskId: input.taskId
    }));

    snapshot = Object.freeze({
      protocol: OMEGA_TERMINAL_BENCH_UNATTESTED_SNAPSHOT_PROTOCOL,
      trust: "unattested",
      executionEligible: false,
      authorization: Object.freeze({
        status: "absent",
        campaignId: null,
        surface: null,
        authorizationReceiptSha256: null
      }),
      pathSafety: Object.freeze({
        status: "snapshot-only",
        nativeOpenatBinding: false,
        executionPathReusePermitted: false
      }),
      datasetVersion: TERMINAL_BENCH_DATASET_VERSION,
      taskId: input.taskId,
      contentSha256,
      materialSnapshotSha256,
      testsSnapshotSha256,
      snapshotSha256,
      instruction,
      taskContract: Object.freeze(taskContract),
      files
    });
  } finally {
    await closeHeldDirectories(heldDirectories);
  }
  if (snapshot === undefined) {
    throw new Error("Terminal-Bench unattested capture did not produce a snapshot.");
  }
  return snapshot;
}

function snapshotCaptureInput(rawInput: unknown): TerminalBenchTaskCaptureInput {
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    throw new TypeError("Terminal-Bench unattested capture input must be an object.");
  }
  const descriptors = Object.getOwnPropertyDescriptors(rawInput);
  const expectedKeys = ["datasetPath", "datasetVersion", "taskId"];
  if (Object.keys(descriptors).sort().join("\0") !== expectedKeys.join("\0")) {
    throw new Error(
      "Terminal-Bench unattested capture input must contain exactly datasetPath, datasetVersion, and taskId."
    );
  }
  const values = Object.fromEntries(expectedKeys.map((key) => {
    const descriptor = descriptors[key];
    if (
      descriptor === undefined ||
      !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
      typeof descriptor.value !== "string"
    ) {
      throw new Error(
        `Terminal-Bench unattested capture input ${key} must be an own string data property.`
      );
    }
    if (descriptor.value.length === 0 || descriptor.value.trim() !== descriptor.value) {
      throw new Error(
        `Terminal-Bench unattested capture input ${key} must be non-empty and normalized.`
      );
    }
    return [key, descriptor.value];
  }));
  return Object.freeze({
    datasetPath: values.datasetPath!,
    datasetVersion: values.datasetVersion!,
    taskId: values.taskId!
  });
}

function assertPosixDirectoryCaptureSupport(): void {
  if (
    fsConstants.O_NOFOLLOW === undefined ||
    fsConstants.O_DIRECTORY === undefined
  ) {
    throw new Error(
      "Terminal-Bench unattested capture requires O_NOFOLLOW and O_DIRECTORY support."
    );
  }
}

function absoluteDirectoryChain(target: string): string[] {
  const parsed = path.parse(target);
  const relative = path.relative(parsed.root, target);
  const directories = [parsed.root];
  let current = parsed.root;
  for (const component of relative.split(path.sep).filter((value) => value.length > 0)) {
    current = path.join(current, component);
    directories.push(current);
  }
  return directories;
}

async function holdDirectory(target: string, label: string): Promise<HeldDirectory> {
  const pathInfo = await lstat(target, { bigint: true }) as BigIntStats;
  if (pathInfo.isSymbolicLink() || !pathInfo.isDirectory()) {
    throw new Error(
      `Terminal-Bench unattested ${label} must be a real directory: ${target}`
    );
  }
  const handle = await open(
    target,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY
  );
  try {
    const descriptorInfo = await handle.stat({ bigint: true }) as BigIntStats;
    const afterPath = await lstat(target, { bigint: true }) as BigIntStats;
    if (
      !descriptorInfo.isDirectory() ||
      !sameDirectoryIdentity(pathInfo, descriptorInfo) ||
      !sameDirectoryIdentity(descriptorInfo, afterPath)
    ) {
      throw new Error(
        `Terminal-Bench unattested ${label} changed while it was opened: ${target}`
      );
    }
    return { path: target, identity: descriptorInfo, handle };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function revalidateHeldDirectories(
  directories: readonly HeldDirectory[]
): Promise<void> {
  for (const directory of directories) {
    const descriptorInfo = await directory.handle.stat({ bigint: true }) as BigIntStats;
    const pathInfo = await lstat(directory.path, { bigint: true }) as BigIntStats;
    if (
      !descriptorInfo.isDirectory() ||
      pathInfo.isSymbolicLink() ||
      !pathInfo.isDirectory() ||
      !sameDirectoryIdentity(directory.identity, descriptorInfo) ||
      !sameDirectoryIdentity(descriptorInfo, pathInfo)
    ) {
      throw new Error(
        `Terminal-Bench unattested directory changed during capture: ${directory.path}`
      );
    }
  }
}

async function closeHeldDirectories(directories: readonly HeldDirectory[]): Promise<void> {
  let closeError: unknown;
  for (const directory of [...directories].reverse()) {
    try {
      await directory.handle.close();
    } catch (error) {
      closeError ??= error;
    }
  }
  if (closeError !== undefined) {
    throw closeError;
  }
}

async function listRegularFiles(
  root: string,
  prefix: string,
  depth: number,
  budget: CaptureBudget,
  heldDirectories: HeldDirectory[]
): Promise<string[]> {
  if (depth > OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxDepth) {
    throw new Error(
      `Terminal-Bench unattested capture exceeds the ${OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxDepth}-level depth limit.`
    );
  }
  budget.discoveredDirectories += 1;
  if (
    budget.discoveredDirectories >
    OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxDirectories
  ) {
    throw new Error(
      `Terminal-Bench unattested capture exceeds the ${OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxDirectories}-directory limit.`
    );
  }
  heldDirectories.push(await holdDirectory(root, `source directory ${root}`));

  const entries: Array<{
    readonly name: string;
    readonly kind: "directory" | "file";
  }> = [];
  const directory = await opendir(root);
  try {
    for await (const entry of directory) {
      budget.discoveredEntries += 1;
      if (
        budget.discoveredEntries >
        OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxEntries
      ) {
        throw new Error(
          `Terminal-Bench unattested capture exceeds the ` +
          `${OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxEntries}-entry limit.`
        );
      }
      const absolutePath = path.join(root, entry.name);
      const relativePath =
        prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Terminal-Bench unattested source must not contain symlinks: ${relativePath}`
        );
      }
      const entryInfo = await lstat(absolutePath, { bigint: true }) as BigIntStats;
      if (entryInfo.isSymbolicLink()) {
        throw new Error(
          `Terminal-Bench unattested source must not contain symlinks: ${relativePath}`
        );
      }
      if (entryInfo.isDirectory()) {
        entries.push({ name: entry.name, kind: "directory" });
        continue;
      }
      if (!entryInfo.isFile()) {
        throw new Error(
          `Terminal-Bench unattested source contains a non-file entry: ${relativePath}`
        );
      }
      assertFileSizeBound(entryInfo.size, relativePath);
      budget.discoveredFiles += 1;
      if (
        budget.discoveredFiles >
        OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFiles
      ) {
        throw new Error(
          `Terminal-Bench unattested capture exceeds the ${OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFiles}-file limit.`
        );
      }
      entries.push({ name: entry.name, kind: "file" });
    }
  } finally {
    await directory.close().catch((error: unknown) => {
      if (
        !(error instanceof Error) ||
        !/Directory handle was closed/u.test(error.message)
      ) {
        throw error;
      }
    });
  }

  const files: string[] = [];
  for (const entry of entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  )) {
    const relativePath =
      prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.kind === "directory") {
      files.push(...await listRegularFiles(
        path.join(root, entry.name),
        relativePath,
        depth + 1,
        budget,
        heldDirectories
      ));
    } else {
      files.push(relativePath);
    }
  }
  return files;
}

async function captureRegularFile(
  target: string,
  relativePath: string,
  budget: CaptureBudget
): Promise<CapturedSourceFile> {
  const pathInfo = await lstat(target, { bigint: true }) as BigIntStats;
  assertSingleLinkRegularFile(pathInfo, relativePath, target);
  assertFileSizeBound(pathInfo.size, relativePath);
  const handle = await open(
    target,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
  );
  try {
    const beforeRead = await handle.stat({ bigint: true }) as BigIntStats;
    assertSingleLinkRegularFile(beforeRead, relativePath, target);
    assertFileSizeBound(beforeRead.size, relativePath);
    assertAggregateSizeBound(budget.capturedBytes, beforeRead.size);
    if (!sameFileIdentity(pathInfo, beforeRead)) {
      throw new Error(
        `Terminal-Bench unattested ${relativePath} changed before it was read: ${target}`
      );
    }
    const bytes = await readExactFile(handle, Number(beforeRead.size));
    const afterRead = await handle.stat({ bigint: true }) as BigIntStats;
    const afterPath = await lstat(target, { bigint: true }) as BigIntStats;
    if (
      afterPath.isSymbolicLink() ||
      !afterPath.isFile() ||
      afterPath.nlink !== 1n ||
      !sameFileIdentity(beforeRead, afterRead) ||
      !sameFileIdentity(afterRead, afterPath)
    ) {
      throw new Error(
        `Terminal-Bench unattested ${relativePath} changed while it was read: ${target}`
      );
    }
    budget.capturedBytes += beforeRead.size;
    return {
      path: relativePath,
      type: "regular",
      mode: Number(beforeRead.mode & 0o7777n),
      size: Number(beforeRead.size),
      sha256: sha256Hex(bytes),
      bytes
    };
  } finally {
    await handle.close();
  }
}

function assertSingleLinkRegularFile(
  info: BigIntStats,
  relativePath: string,
  target: string
): void {
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
    throw new Error(
      `Terminal-Bench unattested ${relativePath} must be a single-link regular file: ${target}`
    );
  }
}

function assertFileSizeBound(size: bigint, relativePath: string): void {
  if (
    size < 0n ||
    size > BigInt(OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFileBytes)
  ) {
    throw new Error(
      `Terminal-Bench unattested ${relativePath} exceeds the ` +
      `${OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxFileBytes}-byte per-file limit.`
    );
  }
}

function assertAggregateSizeBound(current: bigint, next: bigint): void {
  if (
    current + next >
    BigInt(OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxAggregateBytes)
  ) {
    throw new Error(
      `Terminal-Bench unattested capture exceeds the ` +
      `${OMEGA_TERMINAL_BENCH_UNATTESTED_CAPTURE_LIMITS.maxAggregateBytes}-byte aggregate limit.`
    );
  }
}

async function readExactFile(handle: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const result = await handle.read(bytes, offset, size - offset, offset);
    if (result.bytesRead === 0) {
      throw new Error("Terminal-Bench unattested source ended before its captured size.");
    }
    offset += result.bytesRead;
  }
  return bytes;
}

function requiredCapturedFile(
  files: readonly CapturedSourceFile[],
  relativePath: string
): CapturedSourceFile {
  const file = files.find((candidate) => candidate.path === relativePath);
  if (file === undefined) {
    throw new Error(`Terminal-Bench unattested capture is missing ${relativePath}.`);
  }
  return file;
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function sameDirectoryIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid;
}

function materialIdentityDigest(
  domain: string,
  files: readonly CapturedSourceFile[]
): string {
  const descriptors = files.map(({ path: filePath, type, mode, size, sha256 }) => ({
    path: filePath,
    type,
    mode,
    size,
    sha256
  }));
  return sha256Hex(`${domain}\n${JSON.stringify(descriptors)}`);
}

function decodeUtf8(value: Uint8Array, label: string): string {
  try {
    return STRICT_UTF8.decode(value);
  } catch {
    throw new Error(`Terminal-Bench unattested ${label} must be valid UTF-8.`);
  }
}

function parseTerminalBenchTaskToml(text: string): {
  readonly dockerImage: string;
  readonly verifierTimeoutSec: number;
} {
  const sections = new Map<string, Map<string, unknown>>([
    ["", new Map<string, unknown>()]
  ]);
  let current = sections.get("")!;
  for (const sourceLine of text.split(/\r?\n/u)) {
    const line = stripTomlComment(sourceLine).trim();
    if (line.length === 0) {
      continue;
    }
    if (/^\[\[/u.test(line)) {
      throw new Error("unsupported task.toml array table");
    }
    const table = line.match(/^\[([^\]]+)\]$/u);
    if (table !== null) {
      const section = table[1]!.trim();
      if (!TOML_SECTION_PATTERN.test(section) || sections.has(section)) {
        throw new Error(`unsupported or duplicate task.toml table: ${section}`);
      }
      current = new Map<string, unknown>();
      sections.set(section, current);
      continue;
    }
    const separator = firstTomlAssignmentSeparator(line);
    if (separator <= 0) {
      throw new Error(`unsupported task.toml line: ${line}`);
    }
    const key = line.slice(0, separator).trim();
    if (!BARE_TOML_KEY_PATTERN.test(key) || current.has(key)) {
      throw new Error(`unsupported or duplicate task.toml key: ${key}`);
    }
    current.set(key, parseTomlValue(line.slice(separator + 1).trim(), key));
  }

  const environment = sections.get("environment");
  const verifier = sections.get("verifier");
  const dockerImage = environment?.get("docker_image");
  if (
    typeof dockerImage !== "string" ||
    dockerImage.length === 0 ||
    dockerImage.trim() !== dockerImage
  ) {
    throw new Error(
      "task.toml requires [environment].docker_image to be a non-empty string"
    );
  }
  const verifierTimeoutSec = verifier?.get("timeout_sec");
  if (
    typeof verifierTimeoutSec !== "number" ||
    !Number.isFinite(verifierTimeoutSec) ||
    verifierTimeoutSec <= 0
  ) {
    throw new Error(
      "task.toml requires [verifier].timeout_sec to be a positive finite number"
    );
  }
  return { dockerImage, verifierTimeoutSec };
}

function stripTomlComment(source: string): string {
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote === "\"") {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (character === "'") {
        quote = undefined;
      }
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
    } else if (character === "#") {
      return source.slice(0, index);
    }
  }
  if (quote !== undefined || escaped) {
    throw new Error("unterminated task.toml string");
  }
  return source;
}

function firstTomlAssignmentSeparator(line: string): number {
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (quote === "\"") {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (character === "'") quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
    } else if (character === "[") {
      depth += 1;
    } else if (character === "]") {
      depth -= 1;
    } else if (character === "=" && depth === 0) {
      return index;
    }
  }
  return -1;
}

function parseTomlValue(text: string, key: string): unknown {
  if (text.length === 0) {
    throw new Error(`task.toml value for ${key} is empty`);
  }
  if (text.startsWith("\"")) {
    return parseTomlBasicString(text, key);
  }
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'") || text.slice(1, -1).includes("'")) {
      throw new Error(`unsupported task.toml literal string for ${key}`);
    }
    return text.slice(1, -1);
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (text.startsWith("[")) {
    if (!text.endsWith("]")) {
      throw new Error(`unterminated task.toml array for ${key}`);
    }
    return splitTomlArray(text.slice(1, -1), key).map(
      (item) => parseTomlValue(item, key)
    );
  }
  const numeric = text.replaceAll("_", "");
  if (
    /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(numeric)
  ) {
    const value = Number(numeric);
    if (!Number.isFinite(value)) {
      throw new Error(`task.toml number for ${key} must be finite`);
    }
    return value;
  }
  throw new Error(`unsupported task.toml value for ${key}`);
}

function parseTomlBasicString(text: string, key: string): string {
  if (text.length < 2 || !text.endsWith("\"")) {
    throw new Error(`unterminated task.toml basic string for ${key}`);
  }
  let output = "";
  for (let index = 1; index < text.length - 1; index += 1) {
    const character = text[index]!;
    if (character !== "\\") {
      if (character.charCodeAt(0) < 0x20) {
        throw new Error(`task.toml basic string for ${key} contains a control character`);
      }
      output += character;
      continue;
    }
    const escape = text[++index];
    if (escape === undefined || index >= text.length - 1) {
      throw new Error(`invalid task.toml escape for ${key}`);
    }
    const simpleEscapes: Readonly<Record<string, string>> = {
      b: "\b",
      t: "\t",
      n: "\n",
      f: "\f",
      r: "\r",
      "\"": "\"",
      "\\": "\\"
    };
    if (simpleEscapes[escape] !== undefined) {
      output += simpleEscapes[escape];
      continue;
    }
    if (escape !== "u" && escape !== "U") {
      throw new Error(`unsupported task.toml escape \\${escape} for ${key}`);
    }
    const digits = escape === "u" ? 4 : 8;
    const encoded = text.slice(index + 1, index + 1 + digits);
    if (encoded.length !== digits || !/^[0-9A-Fa-f]+$/u.test(encoded)) {
      throw new Error(`invalid task.toml Unicode escape for ${key}`);
    }
    const codePoint = Number.parseInt(encoded, 16);
    if (
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      throw new Error(`invalid task.toml Unicode code point for ${key}`);
    }
    output += String.fromCodePoint(codePoint);
    index += digits;
  }
  return output;
}

function splitTomlArray(inner: string, key: string): string[] {
  if (inner.trim().length === 0) return [];
  const items: string[] = [];
  let start = 0;
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index]!;
    if (quote === "\"") {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (character === "'") quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
    } else if (character === "[") {
      depth += 1;
    } else if (character === "]") {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`invalid task.toml array for ${key}`);
      }
    } else if (character === "," && depth === 0) {
      const item = inner.slice(start, index).trim();
      if (item.length === 0) {
        throw new Error(`invalid empty task.toml array item for ${key}`);
      }
      items.push(item);
      start = index + 1;
    }
  }
  if (quote !== undefined || depth !== 0 || escaped) {
    throw new Error(`unterminated task.toml array for ${key}`);
  }
  const finalItem = inner.slice(start).trim();
  if (finalItem.length > 0) {
    items.push(finalItem);
  }
  return items;
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new TypeError("Terminal-Bench unattested snapshot is not JSON-compatible.");
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
