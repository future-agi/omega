import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { JsonObject, WorkflowRunCreate, WorkflowRunRecord, WorkflowRunStore } from "@omega/core";

/**
 * Per-checkpoint resume reservations, kept on the WAITING run's stored record:
 * `metadata.graphCheckpointResumes = { [checkpointId]: { invocationId, reservedAt, owner } }`.
 * The reservation and the read of the recorded decisions happen in one `saveIf`, so providers (in
 * one process or several) that share a store resume a checkpoint once. A store without `saveIf`
 * gets a get-then-save fallback that is not atomic (core documents the same).
 *
 * With `maxAgeMs`, a reservation held by another boot (a different `instanceId`) and older than that age
 * is taken over inside the same `saveIf`, so racing providers still produce one winner; the new entry
 * carries `tookOver`, the old holder's record. A reservation held by the current boot does not expire by age.
 */
const KEY = "graphCheckpointResumes";
const INSTANCE_ID = randomBytes(8).toString("hex");

interface ReservationOwner {
  readonly pid: number;
  readonly hostname: string;
  readonly instanceId: string;
}

interface Reservation {
  readonly invocationId: string;
  readonly reservedAt: string;
  readonly owner: ReservationOwner;
}

/** The record of a reservation that was taken over by age: the old holder's invocation, time and owner. */
export interface GraphCheckpointReservationTakeover {
  readonly invocationId: string;
  readonly reservedAt: string;
  readonly owner: ReservationOwner;
}

export interface GraphCheckpointReservationOptions {
  /** Take over a reservation from another boot older than this many milliseconds. Unset: nothing expires by age. */
  readonly maxAgeMs?: number | undefined;
}

export type GraphCheckpointReservation<T> =
  | { readonly reserved: true; readonly decisions: T; readonly tookOver?: GraphCheckpointReservationTakeover }
  | { readonly reserved: false; readonly missing?: undefined; readonly holder: { readonly invocationId: string } }
  | { readonly reserved: false; readonly missing: true };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entries(record: WorkflowRunRecord): Record<string, unknown> {
  const stored = record.metadata?.[KEY];
  return isObject(stored) ? stored : {};
}

function reservationFor(record: WorkflowRunRecord, checkpointId: string): Reservation | undefined {
  const entry = entries(record)[checkpointId];
  if (!isObject(entry) || typeof entry.invocationId !== "string" || typeof entry.reservedAt !== "string" || !isObject(entry.owner)) {
    return undefined;
  }
  const owner = entry.owner;
  if (typeof owner.pid !== "number" || typeof owner.hostname !== "string" || typeof owner.instanceId !== "string") {
    return undefined;
  }
  return { invocationId: entry.invocationId, reservedAt: entry.reservedAt, owner: { pid: owner.pid, hostname: owner.hostname, instanceId: owner.instanceId } };
}

function pidIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Stale only on this host, and only when the owner is gone: a different instance of the same pid (a
 * restarted process or container) or a dead pid. Never by age; another host counts as held.
 */
function reservationIsStale(entry: Reservation): boolean {
  if (entry.owner.hostname !== hostname()) {
    return false;
  }
  if (entry.owner.pid === process.pid) {
    return entry.owner.instanceId !== INSTANCE_ID;
  }
  return pidIsDead(entry.owner.pid);
}

/** The age limit the options carry as their own field; an inherited one is ignored. */
function ownMaxAgeMs(options: GraphCheckpointReservationOptions): number | undefined {
  return Object.hasOwn(options, "maxAgeMs") ? options.maxAgeMs : undefined;
}

/**
 * Expired by age: another boot holds it and it is older than `maxAgeMs`. The current boot's reservation
 * does not expire, and an unreadable `reservedAt` does not expire.
 */
function reservationIsExpired(entry: Reservation, maxAgeMs: number | undefined): boolean {
  if (maxAgeMs === undefined || entry.owner.instanceId === INSTANCE_ID) {
    return false;
  }
  const reservedAt = Date.parse(entry.reservedAt);
  return Number.isFinite(reservedAt) && Date.now() - reservedAt > maxAgeMs;
}

/** The live holder's invocation id for this checkpoint, or undefined (stale and, with `maxAgeMs`, expired entries are ignored). */
export function graphCheckpointReservedBy(
  record: WorkflowRunRecord,
  checkpointId: string,
  options: GraphCheckpointReservationOptions = {}
): string | undefined {
  const entry = reservationFor(record, checkpointId);
  return entry !== undefined && !reservationIsStale(entry) && !reservationIsExpired(entry, ownMaxAgeMs(options)) ? entry.invocationId : undefined;
}

function withEntries(current: WorkflowRunRecord, next: Record<string, unknown>): WorkflowRunCreate {
  const metadata: Record<string, unknown> = { ...(current.metadata ?? {}) };
  if (Object.keys(next).length === 0) {
    delete metadata[KEY];
  } else {
    metadata[KEY] = next;
  }
  return {
    workflow: current.workflow,
    input: current.input,
    run: current.run,
    streamEvents: current.streamEvents,
    createdAt: current.createdAt,
    metadata: metadata as JsonObject
  };
}

async function update(
  store: WorkflowRunStore,
  runId: string,
  build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined
): Promise<WorkflowRunRecord | undefined> {
  if (store.saveIf !== undefined) {
    return store.saveIf(runId, build);
  }
  const next = build(await store.get(runId));
  return next === undefined ? undefined : store.save(next);
}

export async function reserveGraphCheckpoint<T>(
  store: WorkflowRunStore,
  runId: string,
  checkpointId: string,
  invocationId: string,
  readDecisions: (current: WorkflowRunRecord) => T,
  options: GraphCheckpointReservationOptions = {}
): Promise<GraphCheckpointReservation<T>> {
  let outcome: GraphCheckpointReservation<T> = { reserved: false, missing: true };
  await update(store, runId, (current) => {
    if (current === undefined) {
      outcome = { reserved: false, missing: true };
      return undefined;
    }
    const held = reservationFor(current, checkpointId);
    const expired = held !== undefined && !reservationIsStale(held) && reservationIsExpired(held, ownMaxAgeMs(options));
    if (held !== undefined && !reservationIsStale(held) && !expired) {
      outcome = { reserved: false, holder: { invocationId: held.invocationId } };
      return undefined;
    }
    const tookOver: GraphCheckpointReservationTakeover | undefined = expired
      ? { invocationId: held.invocationId, reservedAt: held.reservedAt, owner: held.owner }
      : undefined;
    const entry = {
      invocationId,
      reservedAt: new Date().toISOString(),
      owner: { pid: process.pid, hostname: hostname(), instanceId: INSTANCE_ID },
      ...(tookOver !== undefined ? { tookOver } : {})
    };
    outcome = { reserved: true, decisions: readDecisions(current), ...(tookOver !== undefined ? { tookOver } : {}) };
    return withEntries(current, { ...entries(current), [checkpointId]: entry });
  });
  return outcome;
}

/** Drop a reservation, only when `invocationId` matches the holder if one is given. Resolves whether one was dropped. */
export async function releaseGraphCheckpointReservation(
  store: WorkflowRunStore,
  runId: string,
  checkpointId: string,
  invocationId?: string
): Promise<boolean> {
  let released = false;
  await update(store, runId, (current) => {
    released = false;
    if (current === undefined) {
      return undefined;
    }
    const held = entries(current)[checkpointId];
    if (held === undefined || (invocationId !== undefined && (!isObject(held) || held.invocationId !== invocationId))) {
      return undefined;
    }
    const { [checkpointId]: _dropped, ...rest } = entries(current);
    released = true;
    return withEntries(current, rest);
  });
  return released;
}

/**
 * Free a checkpoint reservation stranded by a provider process on another host (or a container
 * restarted under a new hostname). Mirrors core's `releaseWorkflowRunClaim`. A reservation left by a
 * process that exited on this host is taken over automatically and needs no release; with
 * `checkpointReservationMaxAgeMs` set on the provider, one from another boot also expires by age.
 */
export function releaseOmegaGraphWorkflowCheckpointReservation(
  store: WorkflowRunStore,
  runId: string,
  checkpointId: string
): Promise<boolean> {
  return releaseGraphCheckpointReservation(store, runId, checkpointId);
}
