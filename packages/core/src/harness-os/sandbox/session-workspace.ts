import type { Duplex } from "node:stream";
import type { SandboxExecInput, SandboxExecResult, SandboxOutputObserver, SandboxProvider, SandboxWorkspace, SandboxWorkspaceSpec, SandboxWorkspaceAdoptionOptions } from "./types.js";

export type SessionWorkspaceErrorCode = "workspace_conflict" | "workspace_not_found" | "workspace_path_refused"
  | "workspace_too_large" | "workspace_unavailable" | "workspace_busy";

export class SessionWorkspaceError extends Error {
  constructor(readonly code: SessionWorkspaceErrorCode, message: string) {
    super(message);
    this.name = "SessionWorkspaceError";
  }
}

/** Private identity checked by the provider before a persistent resource operation. */
export interface SessionWorkspaceMachineIdentity {
  readonly providerKind: "local" | "machine-exec";
  readonly machineId: string;
  readonly instanceId: string;
  readonly ownershipNonce: string;
}

export interface SessionWorkspaceInspection {
  readonly machine: SessionWorkspaceMachineIdentity;
  readonly workspaceId: string;
  readonly rootDir: string;
}

export interface WorkspaceDirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink" | "other";
  readonly sizeBytes: number;
}

export interface WorkspaceDirectoryListing {
  readonly entries: readonly WorkspaceDirectoryEntry[];
  readonly truncated: boolean;
}

export interface WorkspaceFileRead {
  readonly content: Uint8Array;
  /** SHA-256 of the exact returned bytes; never a timestamp-only revision. */
  readonly revision: string;
}

export interface WorkspaceFileWrite {
  readonly content: Uint8Array;
  /** null means create only; an existing file requires its current content revision. */
  readonly expectedRevision: string | null;
}

export interface WorkspaceTaskContainment {
  readonly scopeId: string;
  readonly contained: boolean;
  readonly checkedAt: string;
  readonly processGroups: number;
  readonly reason?: string; readonly containment?: "proved" | "unknown";
}

/** Task-owned execution is separate from independently owned session PTYs/services. */
export interface WorkspaceTaskExecutionScope {
  readonly scopeId: string;
  exec(input: SandboxExecInput, onOutput?: SandboxOutputObserver): Promise<SandboxExecResult>;
  /** Idempotently fence new execs, stop and verify this scope's children only. */
  contain(): Promise<WorkspaceTaskContainment>; containWithAuthority?(assertCurrent: () => void): Promise<WorkspaceTaskContainment>;
}

/** Optional capability: providers without this capability cannot serve a live AgentSession. */
export interface SessionWorkspaceProvider {
  readonly supportsSessionWorkspace: true;
  inspectSessionMachine(input: { readonly approvedBaseDir: string }): Promise<SessionWorkspaceMachineIdentity>;
  /** Idempotent allocation by unique ownershipScope; recovered handles must be persisted before adoption. */
  createSessionWorkspace(spec: SandboxWorkspaceSpec & { readonly ownershipScope: string }): Promise<SandboxWorkspace>;
  prepareWorkspaceAdoption(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<SandboxWorkspace>;
  commitWorkspaceAdoption(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<void>;
  recoverWorkspaceCleanup(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<void>;
  inspectSessionWorkspace(workspace: SandboxWorkspace): Promise<SessionWorkspaceInspection>;
  listWorkspaceDirectory(workspace: SandboxWorkspace, relativePath: string, maxEntries?: number): Promise<WorkspaceDirectoryListing>;
  readWorkspaceFile(workspace: SandboxWorkspace, relativePath: string, maxBytes?: number): Promise<WorkspaceFileRead>;
  writeWorkspaceFile(workspace: SandboxWorkspace, relativePath: string, input: WorkspaceFileWrite): Promise<{ readonly revision: string; readonly sizeBytes: number }>;
  createWorkspaceTaskScope(workspace: SandboxWorkspace, scopeId: string): Promise<WorkspaceTaskExecutionScope>;
  /** Trusted resource registry supplies its owned port; never expose arbitrary port selection to a client. */
  openWorkspaceTransport(workspace: SandboxWorkspace, input: { readonly port: number; readonly signal?: AbortSignal }): Promise<Duplex>;
}

export interface ExistingSessionWorkspaceSpec {
  /** Canonical existing directory selected by the user, never created or owned by the provider. */
  readonly projectDir: string;
  /** Trusted daemon control base, separate from the project. Adoption uses this approvedBaseDir. */
  readonly controlDir: string;
  readonly ownershipScope: string;
  /** Native selection's no-follow identity, checked again while the attachment is sealed. */
  readonly expectedRootIdentity: { readonly device: string; readonly inode: string };
  readonly label?: string;
}

/** Optional local capability. Managed/remote workspace allocation keeps its existing semantics. */
export interface ExistingSessionWorkspaceProvider {
  readonly supportsExistingSessionWorkspace: true;
  attachSessionWorkspace(spec: ExistingSessionWorkspaceSpec): Promise<SandboxWorkspace>;
  /** Authenticated allocation lookup for close recovery; never opens or allocates the selected project.
   * An absent journal returns undefined; incomplete or mismatched allocation custody is refused. */
  findSessionWorkspaceForCleanup(spec: ExistingSessionWorkspaceSpec): Promise<SandboxWorkspace | undefined>;
  /** Recovers task containment after restart; an unstarted lease gets a durable no-exec tombstone.
   * Never opens the selected project, starts a guardian, or permits execution. */
  recoverWorkspaceTaskScopeForCleanup(workspace: SandboxWorkspace, scopeId: string,
    options: SandboxWorkspaceAdoptionOptions & { readonly ownershipScope: string }): Promise<WorkspaceTaskExecutionScope>;
  /** Stops owned resources and releases attachment proof; never removes project contents. */
  detachSessionWorkspace(workspace: SandboxWorkspace): Promise<void>;
  /** Crash cleanup without reactivating the project or requiring it to remain accessible. */
  recoverSessionWorkspaceDetach(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions): Promise<void>;
  /** Private cleanup only: trusted resource registry supplies its owned loopback port.
   * Proves the control/machine/epoch/scope without requiring the selected project to exist.
   * The caller must authenticate its fixed shutdown protocol; this grants no exec/file access. */
  openSessionWorkspaceCleanupTransport(workspace: SandboxWorkspace, options: SandboxWorkspaceAdoptionOptions & {
    readonly ownershipScope: string; readonly port: number; readonly signal?: AbortSignal;
  }): Promise<Duplex>;
}

export function supportsExistingSessionWorkspace(provider: unknown): provider is SandboxProvider & SessionWorkspaceProvider & ExistingSessionWorkspaceProvider {
  const value = provider as Partial<ExistingSessionWorkspaceProvider> | null;
  return supportsSessionWorkspace(provider) && value?.supportsExistingSessionWorkspace === true
    && typeof value.attachSessionWorkspace === "function" && typeof value.detachSessionWorkspace === "function"
    && typeof value.findSessionWorkspaceForCleanup === "function"
    && typeof value.recoverWorkspaceTaskScopeForCleanup === "function"
    && typeof value.recoverSessionWorkspaceDetach === "function" && typeof value.openSessionWorkspaceCleanupTransport === "function";
}

export function supportsSessionWorkspace(provider: unknown): provider is SandboxProvider & SessionWorkspaceProvider {
  const value = provider as Partial<SessionWorkspaceProvider> | null;
  return value !== null && typeof value === "object" && value.supportsSessionWorkspace === true
    && typeof value.createSessionWorkspace === "function"
    && typeof value.inspectSessionMachine === "function"
    && typeof value.prepareWorkspaceAdoption === "function" && typeof value.commitWorkspaceAdoption === "function"
    && typeof value.recoverWorkspaceCleanup === "function"
    && typeof value.inspectSessionWorkspace === "function" && typeof value.listWorkspaceDirectory === "function"
    && typeof value.readWorkspaceFile === "function" && typeof value.writeWorkspaceFile === "function"
    && typeof value.createWorkspaceTaskScope === "function" && typeof value.openWorkspaceTransport === "function";
}
