/**
 * @module harness-os/machine/machine-exec-provider
 *
 * THE DOOR into a per-tenant machine: a real {@link SandboxProvider} whose workspaces live INSIDE
 * a claimed machine container and whose every operation is a `docker exec` against it. The machine
 * plane provisions the room (`./pool.js` + a provisioner such as
 * `provisioners/docker-machine.mjs` booting `packages/core/provisioners/machine-images/omega-agent.Dockerfile`); this
 * provider is how agent work actually happens in it.
 *
 * ## Isolation, stated honestly
 *
 * The isolation boundary is the MACHINE CONTAINER's, exactly as strong as the driver that made it
 * (`isolationClass: "container"` for the reference provisioner). Workspaces are directories under
 * `/workspaces` inside that one container: they confine this provider's own API (exec cwd, seeded
 * files, artifact collection are all root-checked), but code RUNNING in the machine can reach any
 * path the container exposes, including sibling workspaces. Workspaces within one machine are NOT
 * isolated from each other - the tenant boundary is the machine, per the one-tenant-for-life
 * invariant in `./types.js`. That is also why this provider deliberately does NOT advertise
 * `supportsHostWorkspaceFilesystem`: the workspace is not a host directory, and no host-side
 * filesystem adapter may pretend it is.
 *
 * ## Lifecycle honesty
 *
 * `destroyWorkspace` removes ONE workspace directory and nothing else; the machine keeps running.
 * Destroying the room is the machine plane's job (`pool.release()` -> driver terminate). Files are
 * seeded and collected base64-over-stdin/stdout (binary-safe), never through a host bind mount.
 */
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";

import { createId } from "../../id.js";
import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import type { ArtifactRef, GroundTruthCommandEvidence } from "../../harness-os-contracts.js";
import type { JsonObject } from "../../types.js";
import { SandboxError } from "../sandbox/errors.js"; import { installProviderOperationBoundaries, MACHINE_PUBLIC_OPERATIONS } from "../sandbox/provider-operation-boundary.js";
import { positiveOr, spawnCapped } from "../sandbox/exec.js";
import { openSessionLoopbackTransport } from "../sandbox/session-transport.js";
import { createSessionTaskScope, SESSION_TASK_NOT_DISPATCHED } from "../sandbox/session-task-scope.js";
import { SessionWorkspaceError, type SessionWorkspaceMachineIdentity, type SessionWorkspaceInspection,
  type WorkspaceDirectoryListing, type WorkspaceFileRead, type WorkspaceFileWrite,
  type WorkspaceTaskExecutionScope } from "../sandbox/session-workspace.js";
import { MACHINE_SESSION_WORKSPACE_SCRIPT } from "./session-workspace-script.js";
import { sanitizePrefix, DEFAULT_MAX_COLLECT_FILES } from "../sandbox/workspace.js";
import type {
  CollectArtifactsOptions,
  SandboxExecInput,
  SandboxExecResult,
  SandboxOutputObserver,
  SandboxProvider,
  SandboxWorkspace,
  SandboxWorkspaceAdoptionOptions,
  SandboxWorkspaceSpec
} from "../sandbox/types.js";
import { MachineError, type MachineRecord } from "./types.js";
import {
  CONTAINER_REF,
  MACHINE_EXEC_PIDFILE_DIR,
  MACHINE_EXEC_WORKSPACES_ROOT,
  buildUserExecArgv,
  isContainerGone,
  killLingeringExec,
  machineGlobToRegExp,
  plumb,
  projectMachineEnv,
  resolveInsideWorkspacePosix,
  throwOnWrapperMarker
} from "./machine-exec-command.js";
import { collectedArtifactMetadata } from "../sandbox/collect-metadata.js";

/** The provider `kind` discriminator. */
export const MACHINE_EXEC_PROVIDER_KIND = "machine-exec" as const;

/**
 * The honest isolation statement, exported so surfaces that describe the provider cannot restate
 * it more flatteringly than it is.
 */
export const MACHINE_EXEC_ISOLATION_SUMMARY =
  "Isolation is the machine container's boundary (as strong as the driver that provisioned it). " +
  "Workspaces within one machine are NOT isolated from each other: this provider's API confines " +
  "paths to each workspace root, but code running in the machine shares one filesystem. The " +
  "tenant boundary is the machine itself - one tenant, bound for life, destroyed on release.";

export interface MachineExecSandboxProviderOptions {
  /** The claimed machine to execute inside: a full {@link MachineRecord}, or `{ providerRef }` alone. */
  readonly machine: MachineRecord | { readonly providerRef: string };
  /** Docker CLI binary. Default `docker`. */
  readonly dockerBinary?: string;
  /** Default hard timeout per exec. Default 30s. */
  readonly defaultTimeoutMs?: number;
  /** Default per-stream output cap per exec. Default 1 MB. */
  readonly maxOutputBytes?: number;
  /** Hard ceiling on one collected artifact's decoded size. Default 64 MiB (67,108,864 bytes). */
  readonly maxArtifactBytes?: number;
}

/** Create the machine-backed {@link SandboxProvider}. See the module header for its guarantees. The provider reads its options, the machine handle, a workspace spec and an exec input as the caller set them, never a field only `Object.prototype` holds. */
export function createMachineExecSandboxProvider(
  options: MachineExecSandboxProviderOptions
): SandboxProvider {
  return new MachineExecSandboxProvider(options);
}

interface OwnedWorkspace {
  readonly workspaceId: string;
  readonly recoveryToken: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
/** Workspace directory names this provider mints (and is later willing to `rm -rf`). */
const WORKSPACE_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

const CREATE_WORKSPACE_SCRIPT = `set -u
mkdir -p ${MACHINE_EXEC_WORKSPACES_ROOT} ${MACHINE_EXEC_PIDFILE_DIR} && mkdir "$1"
`;
const SEED_FILE_SCRIPT = `set -u
d=$(dirname "$1") && mkdir -p "$d" && base64 -d > "$1"
`;
const REMOVE_WORKSPACE_SCRIPT = `set -u
rm -rf "$1"
`;
const PROBE_PATH_SCRIPT = `[ -e "$1" ]
`;
const LIST_FILES_SCRIPT = `set -u
find "$1" -type f
`;
/** realpath-confine one candidate, then stream it: line 1 = its physical path, rest = base64. */
const READ_FILE_SCRIPT = `set -u
p=$(realpath "$1" 2>/dev/null) || exit 3
[ -f "$p" ] || exit 3
case "$p" in "$2"/*) : ;; *) exit 3 ;; esac
printf '%s\\n' "$p"
base64 < "$p"
`;

class MachineExecSandboxProvider implements SandboxProvider {
  readonly kind = MACHINE_EXEC_PROVIDER_KIND;
  readonly supportsExecWorkspaceFilesystem = true as const;
  /** See {@link MACHINE_EXEC_ISOLATION_SUMMARY}. */
  readonly isolationSummary = MACHINE_EXEC_ISOLATION_SUMMARY;
  private readonly providerId: string;
  private containerRef: string;
  private readonly sourceContainerRef: string;
  private readonly machineRecord: MachineRecord | undefined;
  private persistentMachine: SessionWorkspaceMachineIdentity | undefined;
  readonly supportsSessionWorkspace = true as const;
  private readonly persistent = new Set<string>();
  private readonly dockerBinary: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxArtifactBytes: number;
  /** In-container workspace roots this provider instance created, by exact rootDir. */
  private readonly created = new Map<string, OwnedWorkspace>();

  constructor(options: MachineExecSandboxProviderOptions) {
    const machine = ownFieldOf(options, "machine");
    if (machine === null || typeof machine !== "object") {
      throw new MachineError("invalid_options", "createMachineExecSandboxProvider requires a machine.");
    }
    const providerRef = ownField(machine, "providerRef"), record = holdsField(machine, "state") ? machine as MachineRecord : undefined;
    if (typeof providerRef !== "string" || !CONTAINER_REF.test(providerRef)) {
      throw new MachineError(
        "invalid_options",
        "machine.providerRef must be a container id/name (a claimed machine's record carries one)."
      );
    }
    if (record !== undefined && (ownField(record, "state") === "terminated" || ownField(record, "state") === "terminating")) {
      throw new MachineError(
        "invalid_options",
        `Machine ${ownField(record, "machineId")} is ${ownField(record, "state")}; a destroyed room cannot host workspaces.`,
        { machineId: ownField(record, "machineId") as string }
      );
    }
    this.containerRef = providerRef;
    this.sourceContainerRef = providerRef;
    this.machineRecord = record;
    this.dockerBinary = ownField(options, "dockerBinary") ?? "docker";
    this.providerId = createId("machine-exec");
    this.defaultTimeoutMs = positiveOr(ownField(options, "defaultTimeoutMs"), DEFAULT_TIMEOUT_MS);
    this.maxOutputBytes = positiveOr(ownField(options, "maxOutputBytes"), DEFAULT_MAX_OUTPUT_BYTES);
    this.maxArtifactBytes = positiveOr(ownField(options, "maxArtifactBytes"), DEFAULT_MAX_ARTIFACT_BYTES);
  }

  async createWorkspace(spec: SandboxWorkspaceSpec = {}): Promise<SandboxWorkspace> {
    spec = ownOptionCopy(spec, SANDBOX_WORKSPACE_SPEC_FIELDS); const prefix = sanitizePrefix(spec.prefix) ?? "omega-sbx-";
    const dirName = `${prefix}${createId("ws")}`;
    if (!WORKSPACE_DIR.test(dirName)) {
      throw new SandboxError("invalid_workspace", `Workspace directory name is not mintable: ${dirName}`);
    }
    const rootDir = `${MACHINE_EXEC_WORKSPACES_ROOT}/${dirName}`;
    const made = await plumb(this.dockerBinary, this.containerRef, CREATE_WORKSPACE_SCRIPT, [rootDir]);
    if (made.exitCode !== 0) {
      throw new SandboxError(
        "spawn_failed",
        `machine-exec could not create workspace ${rootDir} in container ${this.containerRef}: ${made.stderr.trim()}` +
        (/\b(?:EACCES|EPERM|permission denied)\b/iu.test(made.stderr)
          ? ' For workspace or mount permissions, set env: { OMEGA_MACHINE_DOCKER_USER: "UID:GID" } on createCommandMachineDriver to a user with write access, then provision a new machine. 0:0 runs as ROOT and is not recommended.'
          : "")
      );
    }
    const recoveryToken = randomBytes(16).toString("hex");
    const workspace: SandboxWorkspace = {
      id: createId("sbx"),
      rootDir,
      providerId: this.providerId,
      createdAt: new Date().toISOString(),
      ...(spec.label !== undefined ? { label: spec.label } : {}),
      recoveryToken
    };
    this.created.set(rootDir, { workspaceId: workspace.id, recoveryToken });
    try {
      for (const [relPath, content] of Object.entries(spec.files ?? {})) {
        const target = resolveInsideWorkspacePosix(rootDir, relPath);
        if (target === rootDir) {
          throw new SandboxError("path_escape", `Seeded file path resolves to the workspace root: ${relPath}`);
        }
        const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
        const seeded = await plumb(this.dockerBinary, this.containerRef, SEED_FILE_SCRIPT, [target], {
          stdin: bytes.toString("base64")
        });
        if (seeded.exitCode !== 0) {
          throw new SandboxError(
            "spawn_failed",
            `machine-exec could not seed ${relPath} into ${rootDir}: ${seeded.stderr.trim()}`
          );
        }
      }
      return workspace;
    } catch (error) {
      await this.destroyWorkspace(workspace).catch(() => undefined);
      throw error;
    }
  }

  async createSessionWorkspace(spec: SandboxWorkspaceSpec & { readonly ownershipScope: string }): Promise<SandboxWorkspace> {
    spec = ownOptionCopy(spec, SANDBOX_WORKSPACE_SPEC_FIELDS); this.validateOwnershipScope(spec.ownershipScope);
    if (spec.baseDir !== undefined && spec.baseDir !== MACHINE_EXEC_WORKSPACES_ROOT) throw new SessionWorkspaceError("workspace_path_refused", "Machine session base must be /workspaces.");
    await this.inspectMachine();
    const candidate: SandboxWorkspace = { id: createId("sbx"), rootDir: `${MACHINE_EXEC_WORKSPACES_ROOT}/${sanitizePrefix(spec.prefix) ?? "omega-session-"}${createId("ws")}`,
      providerId: this.providerId, createdAt: new Date().toISOString(), recoveryToken: randomBytes(32).toString("hex"), ...(spec.label === undefined ? {} : { label: spec.label }) };
    const allocation = await this.workspaceRequest<{ workspace: SandboxWorkspace; created: boolean }>(candidate, "allocate", { ownershipScope: spec.ownershipScope });
    const workspace = allocation.workspace;
    if (workspace.providerId === this.providerId) {
      this.created.set(workspace.rootDir, { workspaceId: workspace.id, recoveryToken: workspace.recoveryToken! });
      this.persistent.add(workspace.rootDir);
    }
    if (allocation.created) {
      for (const [file, value] of Object.entries(spec.files ?? {})) {
        const target = resolveInsideWorkspacePosix(workspace.rootDir, file);
        if (target === workspace.rootDir) throw new SessionWorkspaceError("workspace_path_refused", "Seed file must name a workspace file.");
        const seeded = await plumb(this.dockerBinary, this.containerRef, SEED_FILE_SCRIPT, [target], { stdin: Buffer.from(value).toString("base64") });
        if (seeded.exitCode !== 0) throw new SessionWorkspaceError("workspace_unavailable", "Initial session files could not be seeded.");
      }
    }
    return workspace;
  }

  async exec(
    workspace: SandboxWorkspace,
    input: SandboxExecInput,
    onOutput?: SandboxOutputObserver
  ): Promise<SandboxExecResult> {
    input = ownExecInput(input); const command = input.command?.trim();
    if (command === undefined || command.length === 0) {
      throw new SandboxError("invalid_command", "SandboxExecInput.command must be a non-empty string.");
    }
    const rootDir = this.assertOwned(workspace);
    if (this.persistent.has(rootDir)) await this.workspaceRequest(workspace, "inspect");
    const cwd = resolveInsideWorkspacePosix(rootDir, input.cwd ?? ".");
    const { envArgs, cliEnv } = projectMachineEnv(input);
    const args = [...(input.args ?? [])];
    const timeoutMs = positiveOr(input.timeoutMs, this.defaultTimeoutMs);
    const maxOutputBytes = positiveOr(input.maxOutputBytes, this.maxOutputBytes);
    const nonce = randomBytes(8).toString("hex");
    const pidfile = `${MACHINE_EXEC_PIDFILE_DIR}/${nonce}.pid`;
    const startedAt = Date.now();
    const run = await spawnCapped({
      command: this.dockerBinary,
      args: buildUserExecArgv({
        containerRef: this.containerRef,
        envArgs,
        root: rootDir,
        cwd,
        pidfile,
        nonce,
        command,
        args
      }),
      cwd: process.cwd(),
      timeoutMs,
      maxOutputBytes,
      env: cliEnv,
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(onOutput !== undefined ? { onOutput } : {})
    });
    const killed = run.timedOut || ownField(run, "cancelled") === true;
    if (killed) {
      // The host child is dead but the in-container process is not: docker exec forwards no
      // signals. Kill the recorded PID's process group inside the machine BEFORE resolving, so a
      // timed-out result never leaves work still burning in the room.
      await killLingeringExec(this.dockerBinary, this.containerRef, pidfile);
    }
    throwOnWrapperMarker(run, nonce, input.cwd ?? ".");
    // The docker CLI detaches with exit 0 when it is terminated, which would make a timed-out or
    // cancelled command look successful. A killed exec must never claim success: normalize to the
    // POSIX timeout convention (124) while keeping the honest flags and signal on the result.
    const exitCode = killed && run.exitCode === 0 ? 124 : run.exitCode;
    if (isContainerGone(run)) {
      throw new SandboxError(
        "invalid_workspace",
        `Machine container ${this.containerRef} is not available: ${run.stderr.trim()}`
      );
    }
    const durationMs = Date.now() - startedAt;
    const evidence: GroundTruthCommandEvidence = {
      command: [command, ...args],
      cwd,
      exitCode,
      durationMs,
      metadata: {
        timedOut: run.timedOut,
        truncated: run.truncated,
        stdoutBytes: run.stdoutBytes,
        stderrBytes: run.stderrBytes,
        machineContainerRef: this.containerRef,
        ...(ownField(run, "signal") !== undefined ? { signal: ownField(run, "signal")! } : {}),
        ...(ownField(run, "cancelled") === true ? { cancelled: true } : {})
      }
    };
    return {
      exitCode,
      stdout: run.stdout,
      stderr: run.stderr,
      durationMs,
      timedOut: run.timedOut,
      truncated: run.truncated,
      ...(ownField(run, "signal") !== undefined ? { signal: ownField(run, "signal")! } : {}),
      ...(ownField(run, "cancelled") === true ? { cancelled: true } : {}),
      evidence
    };
  }

  async collectArtifacts(
    workspace: SandboxWorkspace,
    patterns: readonly string[],
    artifactFs: ArtifactFS,
    options: CollectArtifactsOptions = {}
  ): Promise<readonly ArtifactRef[]> {
    const rootDir = this.assertOwned(workspace);
    if (this.persistent.has(rootDir)) await this.workspaceRequest(workspace, "inspect");
    const maxFiles = positiveOr(options.maxFiles, DEFAULT_MAX_COLLECT_FILES);
    const candidates: string[] = [];
    const seen = new Set<string>();
    let tree: string[] | undefined;
    for (const pattern of patterns) {
      if (!pattern || pattern.trim().length === 0) {
        continue;
      }
      if (pattern.includes("*") || pattern.includes("?")) {
        tree ??= await this.listFiles(rootDir, maxFiles);
        const regex = machineGlobToRegExp(pattern);
        for (const filePath of tree) {
          const relative = filePath.startsWith(`${rootDir}/`) ? filePath.slice(rootDir.length + 1) : filePath;
          if (regex.test(relative) && !seen.has(filePath) && candidates.length < maxFiles) {
            seen.add(filePath);
            candidates.push(filePath);
          }
        }
      } else {
        let resolved: string;
        try {
          resolved = resolveInsideWorkspacePosix(rootDir, pattern);
        } catch {
          continue; // A pattern that lexically escapes matches nothing, same as the local provider.
        }
        if (!seen.has(resolved) && candidates.length < maxFiles) {
          seen.add(resolved);
          candidates.push(resolved);
        }
      }
    }
    const refs: ArtifactRef[] = [];
    for (const candidate of candidates) {
      const collected = await this.readConfinedFile(rootDir, candidate);
      if (collected === undefined) {
        continue; // Missing, not a regular file, or physically outside the root: silently skipped.
      }
      const relative = collected.realPath.slice(rootDir.length + 1) || collected.realPath;
      const ref = await artifactFs.put(collected.bytes, {
        kind: "file",
        label: relative,
        metadata: collectedArtifactMetadata(workspace.id, relative, options) as JsonObject
      });
      refs.push(ref);
    }
    return refs;
  }

  async destroyWorkspace(workspace: SandboxWorkspace): Promise<void> {
    const rootDir = workspace?.rootDir;
    if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
      throw new SandboxError("invalid_workspace", "Workspace has no rootDir.");
    }
    const owned = this.created.get(rootDir);
    if (owned === undefined) {
      // Not ours (or already destroyed). Idempotent ONLY when nothing is there; a live directory
      // this provider did not create is never removed.
      const probe = await plumb(this.dockerBinary, this.containerRef, PROBE_PATH_SCRIPT, [rootDir]);
      if (probe.exitCode === 0) {
        throw new SandboxError(
          "unsafe_destroy",
          `Refusing to destroy a workspace this provider did not create: ${rootDir}`
        );
      }
      return; // Gone (or the whole machine is): destroying it again is a no-op.
    }
    if (workspace.id !== owned.workspaceId || workspace.providerId !== this.providerId || workspace.recoveryToken !== owned.recoveryToken) {
      throw new SandboxError(
        "unsafe_destroy",
        `Refusing to destroy workspace with a mismatched ownership handle: ${rootDir}`
      );
    }
    if (this.persistent.has(rootDir)) {
      await this.workspaceRequest(workspace, "destroy");
      this.created.delete(rootDir);
      this.persistent.delete(rootDir);
      return;
    }
    const dirName = rootDir.startsWith(`${MACHINE_EXEC_WORKSPACES_ROOT}/`)
      ? rootDir.slice(MACHINE_EXEC_WORKSPACES_ROOT.length + 1)
      : "";
    if (rootDir === "/" || dirName.length === 0 || !WORKSPACE_DIR.test(dirName)) {
      throw new SandboxError("unsafe_destroy", `Refusing to destroy a non-workspace path: ${rootDir}`);
    }
    const removed = await plumb(this.dockerBinary, this.containerRef, REMOVE_WORKSPACE_SCRIPT, [rootDir]);
    if (removed.exitCode !== 0 && !isContainerGone(removed)) {
      throw new SandboxError(
        "spawn_failed",
        `machine-exec could not remove workspace ${rootDir}: ${removed.stderr.trim()}`
      );
    }
    this.created.delete(rootDir);
  }

  async prepareWorkspaceAdoption(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<SandboxWorkspace> {
    this.validateAdoption(options);
    return this.workspaceRequest<SandboxWorkspace>(workspace, "prepare", { ownershipScope: options.ownershipScope, providerId: this.providerId });
  }

  async commitWorkspaceAdoption(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<void> {
    this.validateAdoption(options);
    if (workspace.providerId !== this.providerId || typeof workspace.recoveryToken !== "string") {
      throw new SessionWorkspaceError("workspace_unavailable", "Prepared workspace belongs to a different provider.");
    }
    await this.workspaceRequest(workspace, "commit", { ownershipScope: options.ownershipScope });
    this.created.set(workspace.rootDir, { workspaceId: workspace.id, recoveryToken: workspace.recoveryToken });
    this.persistent.add(workspace.rootDir);
  }

  async adoptWorkspace(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<SandboxWorkspace> {
    const prepared = await this.prepareWorkspaceAdoption(workspace, options);
    await this.commitWorkspaceAdoption(prepared, options);
    return prepared;
  }

  async recoverWorkspaceCleanup(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<void> {
    this.validateAdoption(options);
    await this.workspaceRequest(workspace, "destroy", { ownershipScope: options.ownershipScope });
    this.created.delete(workspace.rootDir);
    this.persistent.delete(workspace.rootDir);
  }

  async inspectSessionWorkspace(workspace: SandboxWorkspace): Promise<SessionWorkspaceInspection> {
    this.assertOwned(workspace);
    await this.workspaceRequest(workspace, "inspect");
    return { machine: { ...this.persistentMachine! }, workspaceId: workspace.id, rootDir: workspace.rootDir };
  }

  async inspectSessionMachine(input: { readonly approvedBaseDir: string }): Promise<SessionWorkspaceMachineIdentity> {
    if (input.approvedBaseDir !== MACHINE_EXEC_WORKSPACES_ROOT) throw new SessionWorkspaceError("workspace_path_refused", "Machine session base must be /workspaces.");
    return { ...await this.inspectMachine() };
  }

  async listWorkspaceDirectory(workspace: SandboxWorkspace, relativePath: string, maxEntries = 200): Promise<WorkspaceDirectoryListing> {
    this.assertOwned(workspace);
    return this.workspaceRequest(workspace, "list", { path: relativePath, limit: maxEntries });
  }

  async readWorkspaceFile(workspace: SandboxWorkspace, relativePath: string, maxBytes = 8 * 1024 * 1024): Promise<WorkspaceFileRead> {
    this.assertOwned(workspace);
    const value = await this.workspaceRequest<{ base64: string; revision: string }>(workspace, "read", { path: relativePath, limit: maxBytes });
    return { content: Buffer.from(value.base64, "base64"), revision: value.revision };
  }

  async writeWorkspaceFile(workspace: SandboxWorkspace, relativePath: string, input: WorkspaceFileWrite): Promise<{ revision: string; sizeBytes: number }> {
    this.assertOwned(workspace);
    if (input.content.byteLength > 8 * 1024 * 1024) throw new SessionWorkspaceError("workspace_too_large", "Save exceeds the file size limit.");
    return this.workspaceRequest(workspace, "write", { path: relativePath, base64: Buffer.from(input.content).toString("base64"), expectedRevision: input.expectedRevision });
  }

  async openWorkspaceTransport(workspace: SandboxWorkspace, input: { port: number; signal?: AbortSignal }): Promise<Duplex> {
    const inspected = await this.inspectSessionWorkspace(workspace);
    return openSessionLoopbackTransport({ ...input, machine: { instanceId: inspected.machine.instanceId, dockerBinary: this.dockerBinary } });
  }

  async createWorkspaceTaskScope(workspace: SandboxWorkspace, scopeId: string): Promise<WorkspaceTaskExecutionScope> { workspace = snapshotTaskWorkspace(workspace);
    return createSessionTaskScope({ workspace, scopeId, defaultTimeoutMs: this.defaultTimeoutMs, inspect: () => this.inspectTaskWorkspace(workspace),
      controlGate: true, execute: (request, output) => this.exec(workspace, request, output),
      control: async (script, stdin, gate, onDispatch) => { const inspected = { machine: await this.inspectTaskWorkspace(workspace) }; if (gate && !gate()) return SESSION_TASK_NOT_DISPATCHED; return runWithDispatchAcknowledgement(onDispatch, () => plumb(this.dockerBinary, inspected.machine.instanceId,
        'exec python3 -I -S -c "$1"', [script], { stdin, timeoutMs: 15_000, maxOutputBytes: 16_384 })); } });
  }
  private async inspectTaskWorkspace(workspace: SandboxWorkspace): Promise<SessionWorkspaceMachineIdentity> { this.assertOwned(workspace); await this.workspaceRequest(workspace, "inspect"); return { ...this.persistentMachine! }; }
  private validateOwnershipScope(scope: string): void {
    if (typeof scope !== "string" || scope.length < 1 || scope.length > 1024 || /[\u0000-\u001f]/u.test(scope)) {
      throw new SessionWorkspaceError("workspace_path_refused", "Invalid workspace ownership scope.");
    }
  }

  private validateAdoption(options: SandboxWorkspaceAdoptionOptions): void {
    this.validateOwnershipScope(options.ownershipScope);
    if (options.approvedBaseDir !== MACHINE_EXEC_WORKSPACES_ROOT) {
      throw new SessionWorkspaceError("workspace_path_refused", "Machine session workspaces require the approved /workspaces base.");
    }
  }

  private async inspectMachine(): Promise<SessionWorkspaceMachineIdentity> {
    const record = this.machineRecord;
    if (record === undefined || record.state !== "bound" || !record.tenantId || !record.ownershipNonce) {
      throw new SessionWorkspaceError("workspace_unavailable", "Persistent workspaces require a claimed machine ownership record.");
    }
    const result = await spawnCapped({ command: this.dockerBinary,
      args: ["inspect", "--format", '[{{json .Id}},{{json .State.Running}},{{json (index .Config.Labels "omega.machine.id")}},{{json (index .Config.Labels "omega.machine.nonce")}}]', this.sourceContainerRef],
      cwd: process.cwd(), env: projectMachineEnv({}).cliEnv, timeoutMs: 10_000, maxOutputBytes: 16_384 });
    let actual: unknown;
    try { actual = JSON.parse(result.stdout); } catch { /* Fail closed below. */ }
    if (result.exitCode !== 0 || result.truncated || !Array.isArray(actual) || actual.length !== 4
      || typeof actual[0] !== "string" || !/^[a-f0-9]{64}$/u.test(actual[0]) || actual[1] !== true
      || actual[2] !== record.machineId || actual[3] !== record.ownershipNonce) {
      throw new SessionWorkspaceError("workspace_unavailable", "Machine instance ownership cannot be verified.");
    }
    const machine: SessionWorkspaceMachineIdentity = { providerKind: "machine-exec", machineId: record.machineId, instanceId: actual[0], ownershipNonce: record.ownershipNonce };
    if (this.persistentMachine !== undefined && this.persistentMachine.instanceId !== machine.instanceId) {
      throw new SessionWorkspaceError("workspace_unavailable", "The original machine instance has been replaced.");
    }
    this.persistentMachine = machine;
    // Every subsequent operation targets the measured immutable instance, never the mutable alias.
    this.containerRef = machine.instanceId;
    return machine;
  }

  private async workspaceRequest<T = Record<string, never>>(workspace: SandboxWorkspace, action: string, extra: Record<string, unknown> = {}): Promise<T> {
    const machine = await this.inspectMachine();
    const result = await plumb(this.dockerBinary, machine.instanceId, 'exec python3 -I -S -c "$1"', [MACHINE_SESSION_WORKSPACE_SCRIPT], {
      stdin: JSON.stringify({ ...extra, workspace, action, machine }), maxOutputBytes: 12 * 1024 * 1024, timeoutMs: 15_000 });
    let response: { ok?: boolean; value?: T; code?: string; message?: string } = {};
    try { response = JSON.parse(result.stdout) as typeof response; } catch { /* Refuse malformed/partial protocol output. */ }
    if (result.exitCode === 0 && !result.truncated && response.ok === true) return response.value as T;
    const codes = ["workspace_conflict", "workspace_not_found", "workspace_path_refused", "workspace_too_large", "workspace_unavailable", "workspace_busy"] as const;
    const code = codes.find((candidate) => candidate === response.code) ?? "workspace_unavailable";
    throw new SessionWorkspaceError(code, response.ok === false && typeof response.message === "string" ? response.message : "Workspace operation could not be verified.");
  }

  /** Enumerate regular files under the root, bounded. The walk happens inside the machine. */
  private async listFiles(rootDir: string, maxFiles: number): Promise<string[]> {
    const listed = await plumb(this.dockerBinary, this.containerRef, LIST_FILES_SCRIPT, [rootDir], {
      maxOutputBytes: 8_000_000
    });
    if (listed.exitCode !== 0) {
      return [];
    }
    return listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(0, maxFiles);
  }

  /** Read one file base64-over-stdout with the in-container realpath confinement check. */
  private async readConfinedFile(
    rootDir: string,
    candidate: string
  ): Promise<{ readonly realPath: string; readonly bytes: Buffer } | undefined> {
    // base64 output is 4/3 of the payload plus line breaks; 1.5x leaves honest headroom, and the
    // truncation flag below turns any overshoot into a refusal instead of a corrupt artifact.
    const cap = Math.ceil(this.maxArtifactBytes * 1.5) + 4096;
    const read = await plumb(this.dockerBinary, this.containerRef, READ_FILE_SCRIPT, [candidate, rootDir], {
      maxOutputBytes: cap,
      timeoutMs: 120_000
    });
    if (read.exitCode !== 0) {
      return undefined;
    }
    if (read.truncated) {
      throw new SandboxError(
        "spawn_failed",
        `machine-exec refused to collect ${candidate}: it exceeds the ${this.maxArtifactBytes}-byte artifact ceiling.`
      );
    }
    const newline = read.stdout.indexOf("\n");
    if (newline <= 0) {
      return undefined;
    }
    const realPath = read.stdout.slice(0, newline).trim();
    if (realPath !== rootDir && !realPath.startsWith(`${rootDir}/`)) {
      return undefined;
    }
    const bytes = Buffer.from(read.stdout.slice(newline + 1).replace(/\s+/gu, ""), "base64");
    if (bytes.length > this.maxArtifactBytes) {
      throw new SandboxError(
        "spawn_failed",
        `machine-exec refused to collect ${candidate}: it exceeds the ${this.maxArtifactBytes}-byte artifact ceiling.`
      );
    }
    return { realPath, bytes };
  }

  /** Validate a workspace handle against this provider's own ownership map. */
  private assertOwned(workspace: SandboxWorkspace): string {
    const rootDir = workspace?.rootDir;
    if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
      throw new SandboxError("invalid_workspace", "Workspace has no rootDir.");
    }
    const owned = this.created.get(rootDir);
    if (
      owned === undefined ||
      workspace.id !== owned.workspaceId ||
      workspace.providerId !== this.providerId ||
      workspace.recoveryToken !== owned.recoveryToken
    ) {
      throw new SandboxError("invalid_workspace", `Workspace is not owned by this provider: ${rootDir}`);
    }
    return rootDir;
  }
}

// PPOLL-SANDBOX: the machine handle, the options, the workspace spec and the exec input are read as the caller set them,
// never a field only Object.prototype holds (an inherited providerRef would aim the provider at another container, an
// inherited stdin, args, env or cwd would reach the command). Imports are hoisted; they sit here so the change leaves
// every earlier line where it was.
import { holdsField, ownField } from "../../own-fields.js";
import { ownFieldOf, ownOptionCopy } from "../../sandbox-request.js";
import { ownExecInput, SANDBOX_WORKSPACE_SPEC_FIELDS } from "../sandbox/exec.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { runWithDispatchAcknowledgement } from "../sandbox/dispatch-authority.js";



import { snapshotTaskWorkspace } from "../sandbox/task-workspace-snapshot.js";

installProviderOperationBoundaries(MachineExecSandboxProvider.prototype, MACHINE_PUBLIC_OPERATIONS);
