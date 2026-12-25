import {
  type MemoryStore,
  type MemoryTenancy,
  type MemoryTenancyOptions,
  resolveMemoryTenancy,
} from "../stores/memory.js";
import { ownField } from "./own-fields.js";

/**
 * A view's tenancy, read once when it is created: `options.tenancy`, else the wrapped store's own `tenancy` (every shipped
 * store keeps the one it was created with), else `"single-org"`. The view decides `redactMemoryOperations` and `put`'s
 * supersedes links by itself, so it may not be looser than its store: `"single-org"` over a `"multi-tenant"` store throws
 * a `TypeError`, as does a value that is not a tenancy. A `"multi-tenant"` view over a `"single-org"` store is stricter, and allowed.
 */
export function tenantViewTenancy(
  store: MemoryStore,
  options: MemoryTenancyOptions | undefined,
): MemoryTenancy {
  const given: unknown =
    options !== null && typeof options === "object" ? ownField(options, "tenancy") : undefined; // own (P-POLL B2)
  const kept: unknown = (store as { readonly tenancy?: unknown }).tenancy;
  const storeTenancy = kept === undefined ? undefined : resolveMemoryTenancy(kept);
  const tenancy =
    given === undefined ? (storeTenancy ?? "single-org") : resolveMemoryTenancy(given);
  if (tenancy === "single-org" && storeTenancy === "multi-tenant") {
    throw new TypeError(
      'A tenant view cannot be "single-org" over a "multi-tenant" store: it would let an identity that names no orgId ' +
        "redact or supersede what the store keeps from it. Leave tenancy out to take the store's.",
    );
  }
  return tenancy;
}
