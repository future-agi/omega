/**
 * Some providers have models whose own id starts with the provider's name: `openrouter/free`, `groq/compound`,
 * `nvidia/nemotron-3-ultra-550b-a55b`. A typed `<provider>/<model>` looks the same, so the first part must not be taken
 * away from those: the rest is a model the provider does not have, and the call ends with a 404.
 *
 * Every place in the CLI that takes a provider's name off a typed model name asks here.
 */
import { catalogModelIdsForVendor, bundledCatalogForVendor } from "../connect/models-dev.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import type { ModelRef } from "@omega/core";

/** The part of a model registry the rule reads: the ids known for a provider. */
export interface KnownModelIds {
  listModelIds(
    providerId: string,
    options?: { readonly includeDeprecated?: boolean },
  ): readonly string[];
}

/**
 * `<providerId>/<rest>` when that is a model id of the provider and `rest` alone is not; `undefined` when `rest` is the
 * id to send. A listed id decides (in the list's spelling). OpenRouter needs no list: each of its ids holds a `/`, so a
 * `rest` without one is the end of an id such as `openrouter/auto`.
 */
export function wholeModelId(
  providerId: string,
  rest: string,
  registry?: KnownModelIds,
): string | undefined {
  const whole = `${providerId}/${rest}`;
  const listed = listedModelId(providerId, whole, registry);
  if (listedModelId(providerId, rest, registry) !== undefined) return undefined;
  return listed ?? (providerId === "openrouter" && !rest.includes("/") ? whole : undefined);
}

/**
 * The id under the provider's own name that `rest` can stand for, for a rule about models: as {@link wholeModelId}, and
 * with `unlisted` also one that no list knows (`nvidia/<a new model>`), unless the list has `rest` as an id of its own.
 */
export function idUnderOwnName(
  provider: string,
  rest: string,
  unlisted: boolean,
): string | undefined {
  const providerId = vendorForBackend(provider) ?? provider;
  const whole = wholeModelId(providerId, rest);
  if (whole !== undefined || !unlisted || rest.includes("/")) return whole;
  return listedModelId(providerId, rest) === undefined ? `${providerId}/${rest}` : undefined;
}

/** `ref` with the id to send. A ref that names an endpoint (`openrouter/api/<model>`) already holds it. */
export function withWholeModelId(ref: ModelRef, registry: KnownModelIds): ModelRef {
  const whole =
    ref.endpointId === undefined ? wholeModelId(ref.providerId, ref.modelId, registry) : undefined;
  return whole === undefined ? ref : { ...ref, modelId: whole };
}

/**
 * The model id a name typed for `backend` means, where the backend is already chosen (`--backend`, line mode's `/model`)
 * and the name repeats it: `openrouter:openrouter/free`, `openrouter/openrouter/free` and `openrouter/free` are all
 * `openrouter/free`. `undefined` when the name does not repeat the backend, or what follows is not known to be an id of
 * that provider: the name is then sent as typed.
 */
export function modelIdTypedForBackend(
  backend: string | undefined,
  typed: string,
): string | undefined {
  const vendor = vendorForBackend(backend);
  const parts = /^([A-Za-z0-9._-]+)([:/])(\S.*)$/u.exec(typed.trim());
  if (vendor === undefined || parts === null || vendorForBackend(parts[1]) !== vendor)
    return undefined;
  const rest = parts[3]!;
  if (parts[2] === ":") {
    const inner = modelIdTypedForBackend(vendor, rest);
    return inner ?? (vendor === "openrouter" && rest.includes("/") ? rest : undefined);
  }
  const whole = wholeModelId(vendor, rest);
  if (whole !== undefined) return whole;
  if (vendor === "openrouter") return rest;
  // `nvidia/nvidia/<model>`: only an id the provider lists under its own name, so nothing else changes.
  return rest.toLowerCase().startsWith(`${vendor}/`) ? listedModelId(vendor, rest) : undefined;
}

/** The id as the provider's lists spell it: the registry, the bundled list, or the refreshed one. */
export function listedModelId(
  providerId: string,
  id: string,
  registry?: KnownModelIds,
): string | undefined {
  const wanted = id.toLowerCase();
  for (const ids of [
    registry?.listModelIds(providerId, { includeDeprecated: true }) ?? [],
    bundledCatalogForVendor(providerId)?.models ?? [],
    catalogModelIdsForVendor(providerId),
  ]) {
    const found = ids.find((candidate) => candidate.toLowerCase() === wanted);
    if (found !== undefined) return found;
  }
  return undefined;
}
