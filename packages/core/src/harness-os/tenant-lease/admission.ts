/**
 * @module harness-os/tenant-lease/admission
 *
 * THE CHOKE POINT. One function a server calls before it touches anything belonging to a tenant.
 *
 * A lease plane that a server merely *consults* is decoration: the interesting failures come from
 * the path that forgot to ask. So this module exists to be the single place a control plane asks,
 * and to make the answer hard to ignore:
 *
 *   - {@link TenantAdmission.admit} throws `lease_held` when another live server owns the tenant.
 *     A daemon that routes a request for a tenant it does not own gets a typed refusal it can turn
 *     into a redirect, not a silent second writer.
 *   - {@link TenantAdmission.guard} runs a body ONLY while holding the tenant, and re-checks
 *     ownership at the store on every durable write inside it - so a lease that expires mid-body
 *     stops the writes rather than the intention.
 *
 * ## Two deployment shapes, one mechanism
 *
 * `acquireOnDemand: true` (the default) suits a fleet that self-assigns: whichever server sees the
 * request first takes the tenant and keeps it. `acquireOnDemand: false` suits a placement service
 * that assigns tenants deliberately: a server then only serves what it was given, and anything else
 * is refused even if the tenant is free. The second is stricter and the right choice once placement
 * exists, which is why it is a flag rather than an assumption baked into the mechanism.
 */
import {
  TenantLeaseError,
  tenantLeaseIdentifier,
  type FencedJournalEntry
} from "./types.js";
import type { HeldTenantLease, TenantLeaseManager } from "./manager.js";

export interface TenantAdmissionOptions {
  readonly manager: TenantLeaseManager;
  /**
   * When true (default), a server takes any free tenant it is asked about. When false, it serves
   * only tenants it already holds, for a deployment where something else assigns tenants to nodes.
   */
  readonly acquireOnDemand?: boolean;
  /** Observability seam: called on every decision. Throwing here is swallowed. */
  readonly onDecision?: (decision: TenantAdmissionDecision) => void;
}

export interface TenantAdmissionDecision {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly admitted: boolean;
  /** Present when refused: why, in the store's words. */
  readonly reason?: "held_elsewhere" | "not_assigned";
  readonly currentOwnerId?: string;
}

/** A tenant this server is currently cleared to serve. */
export interface AdmittedTenant {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly token: number;
  /** Durably record something under this admission. Fenced: refused if ownership moved. */
  write(payload: unknown): FencedJournalEntry;
}

export interface TenantAdmission {
  readonly ownerId: string;
  /** Clear this server to serve the tenant, or throw a typed refusal. */
  admit(tenantId: string): AdmittedTenant;
  /** Same, but `undefined` instead of throwing. */
  tryAdmit(tenantId: string): AdmittedTenant | undefined;
  /**
   * Run `body` only while this server holds the tenant. Ownership is proven BEFORE the body starts
   * and every write inside it is fenced at the store, so a takeover mid-body stops the writes.
   */
  guard<T>(tenantId: string, body: (tenant: AdmittedTenant) => T): T;
  /** Tenants this server is serving right now. */
  serving(): readonly string[];
  /** Stop serving a tenant and hand it back immediately. */
  surrender(tenantId: string): void;
}

export function createTenantAdmission(options: TenantAdmissionOptions): TenantAdmission {
  const manager = options.manager;
  if (manager === null || typeof manager !== "object") {
    throw new TenantLeaseError("invalid_options", "createTenantAdmission requires a lease manager.");
  }
  const acquireOnDemand = options.acquireOnDemand !== false;
  const onDecision = options.onDecision;

  function report(decision: TenantAdmissionDecision): void {
    if (onDecision === undefined) {
      return;
    }
    try {
      onDecision(decision);
    } catch {
      // An observer must never change an admission outcome.
    }
  }

  function wrap(lease: HeldTenantLease): AdmittedTenant {
    return {
      tenantId: lease.tenantId,
      ownerId: lease.ownerId,
      token: lease.token,
      write(payload: unknown): FencedJournalEntry {
        // Deliberately goes back through the manager every time rather than caching authority:
        // the point of the token is that it is checked at the store, not remembered here.
        return manager.write(lease.tenantId, payload);
      }
    };
  }

  function tryAdmit(tenantId: string): AdmittedTenant | undefined {
    const id = tenantLeaseIdentifier(tenantId, "tenantId");
    const already = manager.held().find((lease) => lease.tenantId === id);
    if (already !== undefined) {
      report({ tenantId: id, ownerId: manager.ownerId, admitted: true });
      return wrap(already);
    }
    if (!acquireOnDemand) {
      report({ tenantId: id, ownerId: manager.ownerId, admitted: false, reason: "not_assigned" });
      return undefined;
    }
    const taken = manager.tryAcquire(id);
    if (taken === undefined) {
      report({ tenantId: id, ownerId: manager.ownerId, admitted: false, reason: "held_elsewhere" });
      return undefined;
    }
    report({ tenantId: id, ownerId: manager.ownerId, admitted: true });
    return wrap(taken);
  }

  return {
    ownerId: manager.ownerId,

    tryAdmit,

    admit(tenantId: string): AdmittedTenant {
      const id = tenantLeaseIdentifier(tenantId, "tenantId");
      const admitted = tryAdmit(id);
      if (admitted !== undefined) {
        return admitted;
      }
      if (!acquireOnDemand) {
        throw new TenantLeaseError(
          "not_holder",
          `Server ${manager.ownerId} was not assigned tenant ${id} and this deployment does not self-assign. ` +
            "Route the request to the server that holds it."
        );
      }
      // Ask the manager for the authoritative refusal, which carries the current owner - the value a
      // router needs to redirect instead of retry. On the rare race where the tenant became free
      // between the two calls, this succeeds and we wrap the lease exactly as `tryAdmit` would.
      return wrap(manager.acquire(id));
    },

    guard<T>(tenantId: string, body: (tenant: AdmittedTenant) => T): T {
      const id = tenantLeaseIdentifier(tenantId, "tenantId");
      const admitted = this.admit(id);
      return body(admitted);
    },

    serving(): readonly string[] {
      return manager.held().map((lease) => lease.tenantId);
    },

    surrender(tenantId: string): void {
      manager.release(tenantLeaseIdentifier(tenantId, "tenantId"));
    }
  };
}
