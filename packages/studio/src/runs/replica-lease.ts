// A serving replica's lease (A7): one concern. On a store with lease liveness on (its run index carries a runtime lease
// seam), a Studio server is a runtime incarnation: it registers one lease for itself when it starts, renews it at a third
// of its length while it serves, and revokes it when it closes. The owners it creates name this incarnation, so a peer
// replica asks the lease, not the PID, whether the server's runs, queued runs and chat starts are still alive. On a store
// without the seam, nothing is registered and nothing is stamped, as before.
//
// A renew that fails while the lease is still live (a busy store) is retried on the next tick. Only a confirmed end (the
// row ran out or was revoked) gives the incarnation up: the replica then registers a fresh one and renews that, so the
// owners it creates from then on name a live incarnation. Runs the old one owns are left to the ownership fences.

import { randomUUID } from "node:crypto";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioRunIndexStore } from "./run-store.js";
import { RUNTIME_LEASE_MAX_MS, RUNTIME_LEASE_MIN_MS } from "./runtime-leases.js";

export const DEFAULT_REPLICA_LEASE_MS = 30_000;

export interface StudioReplicaLease {
  /** The current incarnation; read it at use time, since a confirmed lost lease switches it to a fresh one. */
  readonly incarnation: RuntimeIdentity;
  /** Stops renewing and revokes the current incarnation's lease; a lease that already ended is left ended. Never rejects. */
  release(): Promise<void>;
}

/**
 * Registers the replica's lease and starts renewing it; undefined when the store has no lease seam (lease liveness off).
 * `onLeaseLost` is told (with no details) each time a confirmed lost lease is replaced by a fresh incarnation.
 */
export async function startReplicaLease(
  index: StudioRunIndexStore, server: string, milliseconds = DEFAULT_REPLICA_LEASE_MS, onLeaseLost?: () => void
): Promise<StudioReplicaLease | undefined> {
  const leases = Object.hasOwn(index, "leases") ? index.leases : undefined;
  if (leases === undefined) return undefined;
  if (!Number.isInteger(milliseconds) || milliseconds < RUNTIME_LEASE_MIN_MS || milliseconds > RUNTIME_LEASE_MAX_MS) {
    throw new Error(`replicaLeaseMs must be a whole number from ${RUNTIME_LEASE_MIN_MS} to ${RUNTIME_LEASE_MAX_MS}`);
  }
  const fresh = (): RuntimeIdentity => ({ deploymentId: "studio-replicas", revision: 1, runtimeId: server, incarnation: randomUUID() });
  let incarnation = fresh();
  let sequence = await leases.register(incarnation, milliseconds);
  let released = false;
  let renewing: Promise<void> = Promise.resolve();
  const renewOnce = async () => {
    try { sequence = await leases.renew(incarnation, sequence, milliseconds); return; } catch { /* transient or ended: ask */ }
    let live: boolean | undefined;
    try { live = await leases.isLive(incarnation); } catch { return; } // The check failed too: not a confirmed end; retry.
    if (live === true || released) return;
    // Confirmed ended: serve on as a fresh incarnation. A failed register leaves the old one and retries on the next tick.
    const next = fresh();
    try { sequence = await leases.register(next, milliseconds); } catch { return; }
    incarnation = next;
    try { onLeaseLost?.(); } catch { /* a reporting failure never stops renewal */ }
  };
  // One renewal at a time; none after release.
  const renew = () => { renewing = renewing.then(() => released ? undefined : renewOnce()); };
  const timer = setInterval(renew, Math.max(1, Math.floor(milliseconds / 3)));
  timer.unref();
  return {
    get incarnation() { return incarnation; },
    async release() {
      released = true;
      clearInterval(timer);
      await renewing;
      try { await leases.expire(incarnation, sequence); } catch { /* already ended: stays ended */ }
    }
  };
}

/** Gives a server's execution context an `incarnation` read from the replica at use time; unchanged without a replica. */
export function withReplicaIncarnation<T extends object>(context: T, replica: StudioReplicaLease | undefined): T {
  if (replica !== undefined) Object.defineProperty(context, "incarnation", { get: () => replica.incarnation, enumerable: true, configurable: true });
  return context;
}

/** Carries a live `incarnation` accessor from `source` onto a spread `copy`, which froze its value at copy time. */
export function keepReplicaIncarnation<T extends object>(copy: T, source: object): T {
  const live = Object.getOwnPropertyDescriptor(source, "incarnation");
  if (live?.get !== undefined) Object.defineProperty(copy, "incarnation", live);
  return copy;
}
