// Interrupted-run recovery: one concern. A run the index says is `running` whose owner is gone (its process
// was killed, or its server in this process closed without settling) ends. When core saved the attempt's result before
// the process died, the run ends as core saved it (succeeded or failed), and its notice reports that; otherwise it
// becomes `interrupted`, keeping the exact last checkpoint it persisted, so Continue can finish it
// (StudioRunIndex.endGone). A run owned by a live process is left alone. Every recovery entry (a server's start, the run
// list, a run's view, cancel, Continue, a follower, a join, a wait) comes through here, so all of them end a run the same
// way. With lease liveness on (A7 slice a1: runs/runtime-leases.ts), a legacy owner's incarnation lease, not its PID,
// says whether its owner is alive.

import { readRuns, type StudioRunRow } from "./run-row.js";
import type { StudioRunStatus } from "@omega/studio-protocol";
import { ownIncarnation, type StudioRunIndex, type StudioRunOwner } from "./run-index.js";
import type { StudioRunIndexStore } from "./run-store.js";

/** Studio server instances alive in this process; an owner naming another one in this process is gone. */
const liveServers = new Set<string>();

export function registerLiveStudioServer(server: string): () => void {
  liveServers.add(server);
  return () => { liveServers.delete(server); };
}

/** True when the process (or, in this process, the server) that owned a run no longer exists. */
export function studioRunOwnerGone(owner: Pick<StudioRunOwner, "pid" | "server">): boolean {
  if (owner.pid === process.pid) return !liveServers.has(owner.server);
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return true;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    // EPERM: the process exists under another user. Only "no such process" means gone.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * The one liveness decision of a run's owner, used by every run-owner check (recovery, a run's summary inside a write,
 * withdrawing orphaned tool calls). `lease` is the owner's incarnation lease (studioRunOwnerLease): live means alive,
 * ended means gone. Without one (lease liveness off, no incarnation, or no lease row) the PID probe decides, as before.
 */
export function studioRunOwnerAlive(owner: Pick<StudioRunOwner, "pid" | "server"> | undefined, lease: boolean | undefined): boolean {
  return lease ?? (owner !== undefined && !studioRunOwnerGone(owner));
}

/** The owner's incarnation lease on a store with lease liveness on; undefined (nothing awaited) when there is none to ask. */
export function studioRunOwnerLease(index: StudioRunIndexStore, owner: Pick<StudioRunOwner, "incarnation"> | undefined): Promise<boolean | undefined> | undefined {
  const leases = Object.hasOwn(index, "leases") ? index.leases : undefined;
  const serving = leases === undefined ? undefined : ownIncarnation(owner);
  return serving === undefined ? undefined : leases!.isLive(serving);
}

/** studioRunOwnerLease on the SQLite core, inside one SQLite write: the same lease row, read synchronously. */
export function studioRunOwnerLeaseSync(index: StudioRunIndex, owner: Pick<StudioRunOwner, "incarnation"> | undefined): boolean | undefined {
  const leases = index.runtimeLeases;
  const serving = leases === undefined ? undefined : ownIncarnation(owner);
  return serving === undefined ? undefined : leases!.isLiveSync(serving);
}

/** The one decision, read synchronously inside a SQLite write: queued runs' and chat starts' owners carry no attempt. */
export function studioRunOwnerAliveSync(index: StudioRunIndex, owner: Pick<StudioRunOwner, "pid" | "server" | "incarnation">): boolean {
  return studioRunOwnerAlive(owner, studioRunOwnerLeaseSync(index, owner));
}

/**
 * Ends every running run whose owner is gone: as core saved it when it did, else interrupted. Returns the ids it marked
 * interrupted; a run that ended as core saved it is not one of them (Continue has nothing left to finish).
 */
export async function recoverInterruptedRuns(index: StudioRunIndexStore, now: () => string = () => new Date().toISOString()): Promise<string[]> {
  const interrupted: string[] = [];
  for (const entry of await readRuns(index, "running", "row")) if (await endIfOwnerGone(index, entry, now) === "interrupted") interrupted.push(entry.id);
  return interrupted;
}

/**
 * The same for one run read from the index (used on reads, so a peer's crash shows without a restart). True when it
 * ended the run, interrupted or as core saved it: the caller reads the run again.
 */
export async function recoverInterruptedRun(index: StudioRunIndexStore, entry: Pick<StudioRunRow, "id" | "status" | "owner">, now: () => string = () => new Date().toISOString()): Promise<boolean> {
  return await endIfOwnerGone(index, entry, now) !== undefined;
}

/** The status a running run whose owner is gone was ended with, or undefined when it was left alone or moved on. */
async function endIfOwnerGone(index: StudioRunIndexStore, entry: Pick<StudioRunRow, "id" | "status" | "owner">, now: () => string): Promise<StudioRunStatus | undefined> {
  if (entry.status !== "running") return undefined;
  const owner = Object.hasOwn(entry, "owner") ? entry.owner : undefined;
  if (owner !== undefined && Object.hasOwn(owner, "runtime") && owner.runtime !== undefined) {
    return Object.hasOwn(entry, "id") ? await index.endExpiredRevision(entry.id, owner, now()) : undefined;
  }
  // A7 slice a1, only with lease liveness on: a legacy owner's incarnation lease decides, not its PID. An incarnation
  // with no lease row falls through to the probe below. With it off, nothing here changes.
  const asked = studioRunOwnerLease(index, owner);
  if (studioRunOwnerAlive(entry.owner, asked === undefined ? undefined : await asked)) return undefined;
  return await index.endGone(entry.id, entry.owner?.attempt, now());
}
