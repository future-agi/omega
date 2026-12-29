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

/**
 * The id that a typed `<providerId>/<rest>` or `<providerId>:<rest>` asks that provider for: `rest`. Only the provider's own
 * name in front goes, so `groq/openai/gpt-oss-120b` is Groq's `openai/gpt-oss-120b`. The name stays where it is a part of the
 * id: one {@link wholeModelId} knows, and one no list has at a provider that lists others under its own name
 * (`nvidia/<a new model>`). Typed twice, the second one is a part of the id.
 */
export function modelIdAfterProvider(
  providerId: string,
  rest: string,
  registry?: KnownModelIds,
): string {
  const own = `${providerId.toLowerCase()}/`;
  if (rest.toLowerCase().startsWith(own)) {
    const again = rest.slice(own.length);
    if (providerId === "openrouter" && again.includes("/")) return again;
    return listedModelId(providerId, rest, registry) ?? rest;
  }
  const whole = wholeModelId(providerId, rest, registry);
  if (whole !== undefined) return whole;
  const newId =
    !rest.includes("/") &&
    listedModelId(providerId, rest, registry) === undefined &&
    idLists(providerId, registry).some((ids) => ids.some((id) => id.toLowerCase().startsWith(own)));
  return newId ? `${providerId}/${rest}` : rest;
}

/** `ref` with the id to send. A ref that names an endpoint (`openrouter/api/<model>`) already holds it. */
export function withWholeModelId(ref: ModelRef, registry: KnownModelIds): ModelRef {
  if (ref.endpointId !== undefined) return ref;
  const modelId = modelIdAfterProvider(ref.providerId, ref.modelId, registry);
  return modelId === ref.modelId ? ref : { ...ref, modelId };
}

/**
 * The model id a name typed for `backend` means, where the backend is already chosen (`--backend`, line mode's `/model`)
 * and the name repeats it: `openrouter:openrouter/free`, `openrouter/openrouter/free` and `openrouter/free` are all
 * `openrouter/free`, and `poe/claude-sonnet-5.5` is Poe's `claude-sonnet-5.5` ({@link modelIdAfterProvider}). `undefined`
 * when the name does not repeat the backend: the name is then sent as typed.
 */
export function modelIdTypedForBackend(
  backend: string | undefined,
  typed: string,
): string | undefined {
  const vendor = vendorForBackend(backend);
  const parts = /^([A-Za-z0-9._-]+)[:/](\S.*)$/u.exec(typed.trim());
  return vendor === undefined || parts === null || vendorForBackend(parts[1]) !== vendor
    ? undefined
    : modelIdAfterProvider(vendor, parts[2]!);
}

/** The id as the provider's lists spell it: the registry, the bundled list, or the refreshed one. */
export function listedModelId(
  providerId: string,
  id: string,
  registry?: KnownModelIds,
): string | undefined {
  const wanted = id.toLowerCase();
  for (const ids of idLists(providerId, registry)) {
    const found = ids.find((candidate) => candidate.toLowerCase() === wanted);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** `typed` as `ids` spell it. As typed when it is one of them, when none matches, and when two differ only in capitals. */
export function modelIdAsListed(ids: readonly string[], typed: string): string {
  if (ids.includes(typed)) return typed;
  const wanted = typed.toLowerCase();
  const spellings = new Set(ids.filter((id) => id.toLowerCase() === wanted));
  return spellings.size === 1 ? [...spellings][0]! : typed;
}

/**
 * The model id typed for one of Omega's own providers, in that provider's spelling: most of them know an id only in its
 * own capitals. The server that OPENAI_BASE_URL or ANTHROPIC_BASE_URL names has models of its own, so it gets the name as
 * typed. A ChatGPT sign-in has no list and serves OpenAI's ids.
 */
export function modelIdAsProviderSpells(
  providerId: string,
  typed: string,
  env: NodeJS.ProcessEnv,
  registry?: KnownModelIds,
): string {
  const address =
    providerId === "openai"
      ? env.OPENAI_BASE_URL
      : providerId === "anthropic"
        ? env.ANTHROPIC_BASE_URL
        : undefined;
  if (address?.trim()) return typed;
  const lists = idLists(providerId === "openai-chatgpt" ? "openai" : providerId, registry);
  return modelIdAsListed(lists.flat(), typed);
}

/** The line that says once that `model` went out in other capitals than the name typed for it; undefined when it did not. */
export function respelledModelLine(typed: string | undefined, model: string): string | undefined {
  const name = typed?.trim() ?? "";
  const id = name.slice(-model.length);
  const before = name.slice(0, -model.length);
  if (id === model || id.toLowerCase() !== model.toLowerCase() || !/^$|[/:]$/u.test(before))
    return undefined;
  return `omega: the provider spells this model ${model}, so that is the name sent, not ${id}.`;
}

const idLists = (
  providerId: string,
  registry: KnownModelIds | undefined,
): readonly (readonly string[])[] => [
  registry?.listModelIds(providerId, { includeDeprecated: true }) ?? [],
  bundledCatalogForVendor(providerId)?.models ?? [],
  catalogModelIdsForVendor(providerId),
];
