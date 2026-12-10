// Which wrapped object a fleet HTTP handler's caller reaches, by its tenant: one concern. Internal: the four fleet
// handlers (the ledger, the model pool, the capability plane and the registry) use it, and the package index does not
// export it. The handler takes the object itself, served to the one tenant `options.tenantId` names, or a function
// `(tenantId) => object` that gives each tenant its own. It never serves two tenants from one object.

import { callerTenantId, type HandlerCaller } from "./remote-handler-caller.js";
import type { PerTenant } from "./remote-capability-auth.js";
import type { HandlerSettings } from "./remote-handler-options.js";

/** What {@link TenantResolver} decided for a caller: the object to serve, or the refusal (401: no tenant, 403: not this one's). */
export type TenantTarget<T> = { readonly target: T } | { readonly refused: 401 | 403 | 500 };

/** The refusal answer for `status`: it names no tenant, token or object. */
export function tenantRefusalBody(status: 401 | 403 | 500): { readonly error: string } {
  if (status === 401) return { error: "unauthorized: the caller has no tenant" };
  if (status === 403) return { error: "forbidden: the caller's tenant does not own this resource" };
  return { error: "tenant resource unavailable" };
}

export type TenantResolver<T extends object> = (caller: HandlerCaller) => Promise<TenantTarget<T>>;

/**
 * Checks, when a handler is created, that every admitted caller will have a tenant, and returns the resolver of a
 * caller's object. Throws, naming `handler`, when no `authorize` is given (a `token` alone names no tenant) unless
 * `dangerouslyAllowUnauthenticated: true` opts in (then one plain object, and no function), and when a plain object has
 * no non-empty string `tenantId` option to be served to. A function's result is kept per tenant for the handler's
 * lifetime, concurrent first requests for one tenant share one open, and one object returned for two tenants is
 * refused (500) for the second.
 */
export function tenantResolver<T extends object>(resource: PerTenant<T>, settings: HandlerSettings, handler: string): TenantResolver<T> {
  const perTenant = typeof resource === "function";
  // `settings` has no prototype; still, read each setting as an own property only.
  const setting = (key: keyof HandlerSettings): unknown => (Object.hasOwn(settings, key) ? settings[key] : undefined);
  if (setting("dangerouslyAllowUnauthenticated") === true) {
    if (perTenant) throw new Error(`${handler}: an unauthenticated caller has no tenant; pass one object, not a function.`);
    return async () => ({ target: resource as T });
  }
  if (typeof setting("authorize") !== "function") {
    throw new Error(
      `${handler}: requires \`authorize\`, which returns { tenantId } for the caller (a \`token\` alone names no tenant). ` +
        "Pass `token` as well to also require the bearer token."
    );
  }
  if (!perTenant) {
    const served = setting("tenantId");
    if (typeof served !== "string" || served.length === 0) {
      throw new Error(`${handler}: pass \`tenantId\`, the one tenant this object serves, or a function (tenantId) => object that gives each tenant its own.`);
    }
    return async (caller) => {
      const tenantId = callerTenantId(caller);
      if (tenantId === undefined) return { refused: 401 };
      return tenantId === served ? { target: resource as T } : { refused: 403 };
    };
  }
  const open = resource as (tenantId: string) => T | undefined | Promise<T | undefined>;
  const kept = new Map<string, T>();
  const owner = new WeakMap<object, string>();
  // One open per tenant at a time: concurrent first requests share its verdict. A refusal is not kept, so a later
  // request opens again.
  const opening = new Map<string, Promise<TenantTarget<T>>>();
  const openFor = async (tenantId: string): Promise<TenantTarget<T>> => {
    let opened: T | undefined;
    try {
      opened = await open(tenantId);
    } catch {
      return { refused: 500 }; // the error's text is the host's, never the caller's
    }
    if (typeof opened !== "object" || opened === null) return { refused: 403 };
    const claimed = owner.get(opened);
    if (claimed !== undefined && claimed !== tenantId) return { refused: 500 };
    owner.set(opened, tenantId);
    kept.set(tenantId, opened);
    return { target: opened };
  };
  return async (caller) => {
    const tenantId = callerTenantId(caller);
    if (tenantId === undefined) return { refused: 401 };
    const have = kept.get(tenantId);
    if (have !== undefined) return { target: have };
    let pending = opening.get(tenantId);
    if (pending === undefined) {
      pending = openFor(tenantId).finally(() => opening.delete(tenantId));
      opening.set(tenantId, pending);
    }
    return pending;
  };
}
