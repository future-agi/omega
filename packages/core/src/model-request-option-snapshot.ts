import { carryProviderRequestMask } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const optionSnapshots = Symbol("omega.model-request-option-snapshots");
type ScopedRequest = ModelRequest & { readonly [optionSnapshots]?: WeakMap<ModelProvider, unknown> };

/** Private to an attempt, retained through request spreads and nested budget wrappers, never on the wire. */
export function withModelRequestOptionScope(request: ModelRequest): ModelRequest {
  const scoped: ScopedRequest = {
    ...request,
    [optionSnapshots]: (request as ScopedRequest)[optionSnapshots] ?? new WeakMap<ModelProvider, unknown>()
  };
  return carryProviderRequestMask(request, scoped);
}

/** Capture detached options once before reservation; unbudgeted calls still read fresh options. */
export function snapshotModelRequestOptions<T>(provider: ModelProvider, request: ModelRequest, capture: () => T): T {
  const snapshots = (request as ScopedRequest)[optionSnapshots];
  if (snapshots === undefined) return capture();
  if (!snapshots.has(provider)) snapshots.set(provider, capture());
  return snapshots.get(provider) as T;
}
