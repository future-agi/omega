// Durable record of the workspace each running agent process owns, so a workspace left behind by a
// killed process (SIGKILL skips `finally`) is removed the next time a harness starts on the root.
//
// `<rootDir>/sdk/process-workspaces/<processId>.json` holds the workspace and the OS process that
// owns it (pid, host, instance id and, on Linux, process start; see `runtime/process-owner.ts`). It is
// written right after the workspace is created and removed right after it is destroyed, and only
// for a provider that can recover cleanup (`canSweepWorkspaces`): an entry nothing could ever sweep
// would pile up. At boot, while the harness holds the root lock, `sweepOrphanWorkspaces` recovers
// every entry whose owner is not running through the provider's proof-backed
// `recoverWorkspaceCleanup` (which refuses a root without the provider's own ownership record).
// Running agent processes of this module copy are tracked in memory, not by pid, so an entry left by
// an earlier process that had this same pid (a container restarting node as PID 1) is swept, while
// an in-process reopen never touches a process that is still running.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { supportsWorkspaceCleanupRecovery, type SandboxProvider, type SandboxWorkspace } from "../../harness-os-sandbox.js";
import {
  classifyProcessOwner,
  currentProcessOwner,
  parseProcessOwner,
  type ProcessOwnerProbe,
  type ProcessOwnerRecord
} from "../runtime/process-owner.js";

/** The ownership scope the built-in providers stamp when none is given. */
const DEFAULT_OWNERSHIP_SCOPE = "local";

interface WorkspaceEntry extends ProcessOwnerRecord {
  readonly processId: string;
  readonly workspace: SandboxWorkspace;
}

/** Entry files of agent processes this module copy is running now. */
const liveEntries = new Set<string>();

function ledgerDir(rootDir: string): string {
  return path.join(rootDir, "sdk", "process-workspaces");
}

function entryPath(rootDir: string, processId: string): string {
  return path.join(ledgerDir(rootDir), `${encodeURIComponent(processId)}.json`);
}

/** True when `provider` can remove a workspace after a restart, so recording it is worth it. */
export function canSweepWorkspaces(provider: SandboxProvider): boolean {
  return supportsWorkspaceCleanupRecovery(provider) && provider.workspaceCleanupBaseDir !== undefined;
}

/**
 * Record that `processId` (in this OS process) owns `workspace`. Nothing is written when `provider`
 * cannot sweep it (see {@link canSweepWorkspaces}). Returns whether an entry was written.
 */
export function recordProcessWorkspace(
  rootDir: string,
  processId: string,
  workspace: SandboxWorkspace,
  provider: SandboxProvider,
  probe: ProcessOwnerProbe = {}
): boolean {
  if (!canSweepWorkspaces(provider)) return false;
  mkdirSync(ledgerDir(rootDir), { recursive: true });
  const file = entryPath(rootDir, processId);
  const entry: WorkspaceEntry = { ...currentProcessOwner(probe), processId, workspace };
  writeFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  liveEntries.add(file);
  return true;
}

/** Forget the workspace of `processId` (it was destroyed). */
export function forgetProcessWorkspace(rootDir: string, processId: string): void {
  const file = entryPath(rootDir, processId);
  liveEntries.delete(file);
  rmSync(file, { force: true });
}

/** What a sweep did: the workspace ids it removed, and the entries it could not recover. */
export interface OrphanWorkspaceSweep {
  readonly removed: readonly string[];
  readonly failed: readonly { readonly processId: string; readonly error: string }[];
}

/** Options of {@link sweepOrphanWorkspaces}. */
export interface OrphanWorkspaceSweepOptions {
  /**
   * The caller holds the root lock, so no harness on another host is live on this root and entries
   * written there are orphans. `false` (a harness started with `rootLock: false`) leaves them alone.
   * Default `true`.
   */
  readonly rootLocked?: boolean;
  /** Ports for tests: this process's identity and the liveness probes. */
  readonly probe?: ProcessOwnerProbe;
}

/**
 * Remove the workspaces of agent processes that are not running. Kept: entries of this module
 * copy's running processes, entries of another live process on this host, unreadable entries, and
 * everything when the provider cannot recover cleanup. Never throws for one entry; a failed recovery
 * is reported and retried at the next boot.
 */
export async function sweepOrphanWorkspaces(
  rootDir: string,
  provider: SandboxProvider,
  options: OrphanWorkspaceSweepOptions = {}
): Promise<OrphanWorkspaceSweep> {
  const removed: string[] = [];
  const failed: { processId: string; error: string }[] = [];
  let names: string[];
  try {
    names = readdirSync(ledgerDir(rootDir)).filter((name) => name.endsWith(".json"));
  } catch {
    return { removed, failed };
  }
  if (!supportsWorkspaceCleanupRecovery(provider) || provider.workspaceCleanupBaseDir === undefined) {
    return { removed, failed };
  }
  for (const name of names) {
    const file = path.join(ledgerDir(rootDir), name);
    if (liveEntries.has(file)) continue;
    let entry: WorkspaceEntry;
    try {
      entry = JSON.parse(readFileSync(file, "utf8")) as WorkspaceEntry;
    } catch {
      continue;
    }
    const owner = parseProcessOwner(entry);
    if (owner === undefined || typeof entry.workspace?.rootDir !== "string") continue;
    const state = classifyProcessOwner(owner, options.probe);
    if (state === "live" || (state === "other-host" && options.rootLocked === false)) continue;
    try {
      await provider.recoverWorkspaceCleanup(entry.workspace, {
        approvedBaseDir: provider.workspaceCleanupBaseDir,
        ownershipScope: provider.workspaceCleanupOwnershipScope ?? DEFAULT_OWNERSHIP_SCOPE
      });
      rmSync(file, { force: true });
      removed.push(entry.workspace.id);
    } catch (error) {
      failed.push({ processId: String(entry.processId), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { removed, failed };
}
