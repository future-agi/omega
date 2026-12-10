// The runtime lease seam (A7 slice a1): one concern. A server replica is a runtime incarnation (store/revision-ownership.ts's
// RuntimeIdentity) with one lease row: sequenced, renewed before it runs out, and ended by expiry or revocation. There is
// one lease mechanism, the studio_runtime_leases rows managed revisions already use; this module is only its interface,
// so slice-2 work (proof of death, admission handover) can build on it without touching the stores.
//
// Recovery (runs/interrupted-recovery.ts) asks it whether a legacy owner's incarnation is alive, instead of probing the
// owner's PID, ONLY on a store with lease liveness on: the a1 flag (StudioDevStore.open({ runtimeLeaseLiveness: true }))
// or the Postgres store. A live lease means the run is never interrupted; an expired or revoked one ends it, fenced by the
// owner's attempt; an incarnation with no lease row is left to the PID probe, as today. Managed-revision owners
// (owner.runtime) keep their own recovery path (endExpiredRevision), which this seam does not change.

import type { RuntimeIdentity } from "../store/revision-ownership.js";

/** Lease durations, in milliseconds, that a store accepts (the managed-revision bounds). */
export const RUNTIME_LEASE_MIN_MS = 1_000;
export const RUNTIME_LEASE_MAX_MS = 300_000;

export interface StudioRuntimeLeases {
  /** Registers the incarnation's lease for `milliseconds` from the store's clock; its sequence (1). Rejects if one exists. */
  register(identity: RuntimeIdentity, milliseconds: number): Promise<number>;
  /** Extends a lease that has not run out, at its current `sequence`; the next sequence. Rejects otherwise. */
  renew(identity: RuntimeIdentity, sequence: number, milliseconds: number): Promise<number>;
  /** True while the lease runs (not expired, not revoked); false once it ended; undefined when the incarnation has none. */
  isLive(identity: RuntimeIdentity): Promise<boolean | undefined>;
  /** Ends the lease now (revokes it) at its current `sequence`; the next sequence. Rejects otherwise. An ended lease stays ended. */
  expire(identity: RuntimeIdentity, sequence: number): Promise<number>;
}
