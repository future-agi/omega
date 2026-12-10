import type { JsonObject, ModelProvider, ModelRequest } from "../types.js";
import { isModelId } from "../runtime-model-response-telemetry.js";

// Pure field and endpoint helpers for model and embedding telemetry. This module imports nothing from
// the tracing, OpenTelemetry or trace-context modules, so any of them can depend on it.

/** Internal: only an HTTP endpoint's host and effective port may enter inference telemetry. */
export function parseGenAiServerEndpoint(value: unknown): { address: string; port: number } | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const address = url.hostname.replace(/^\[|\]$/g, "");
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    return address.length > 0 && address.length <= 253 && Number.isInteger(port) && port >= 1 && port <= 65535
      ? { address, port } : undefined;
  } catch { return undefined; }
}

// Internal, instance-local metadata; unknown/custom providers never inherit a guessed endpoint.
export const modelServerEndpoints = new WeakMap<ModelProvider, ReturnType<typeof parseGenAiServerEndpoint>>();

/** Strict own reads for unchecked telemetry, including optional array metadata. */
export function embeddingField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}

/** Permit a leading provider scope marker, retaining the existing model-id guard and original 200-character bound. */
export function embeddingModelId(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 200 && isModelId(value.startsWith("@") ? value.slice(1) : value) ? value : undefined;
}

/** Internal: which provider defaults a request applies, read from what the provider builds for it (names and modes only). */
export type ProviderAppliedDefaultsReader = (
  request: ModelRequest,
  hint: { readonly hardBudget: boolean }
) => { readonly appliedDefaults: JsonObject | undefined; readonly toolCount: number; readonly serverToolCount: number } | undefined;

// Internal, instance-local like modelServerEndpoints: a wrapper carries its inner provider's reader.
export const providerAppliedDefaultsReaders = new WeakMap<ModelProvider, ProviderAppliedDefaultsReader>();

/** Gives `to` the reader of `from`, when it has one. */
export function carryAppliedDefaultsReader(from: ModelProvider, to: ModelProvider): void {
  const reader = providerAppliedDefaultsReaders.get(from);
  if (reader !== undefined) providerAppliedDefaultsReaders.set(to, reader);
}

/** The defaults `provider` applies to `request`; undefined when it has no reader or the request cannot be built. */
export function providerAppliedDefaults(provider: ModelProvider, request: ModelRequest, hint: { readonly hardBudget: boolean }): ReturnType<ProviderAppliedDefaultsReader> {
  const reader = providerAppliedDefaultsReaders.get(provider);
  if (reader === undefined) return undefined;
  try {
    return reader(request, hint);
  } catch {
    return undefined; // a request the provider refuses is refused by the send itself
  }
}
