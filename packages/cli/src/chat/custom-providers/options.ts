import { detectProviders } from "../onboarding-wizard.js";
import type { TuiModelOption } from "../tui/types.js";
import type { CustomProviderDef } from "./types.js";
import { loadCustomProviders } from "./with-overlay.js";
import { overlayProviderConfigured, waitingOverlayProviders } from "../../connect/model-registry-providers.js";
import { chatProviderCatalogEntryForBackend } from "../provider-catalog-data.js";

export function customProviderOptions(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly TuiModelOption[] {
  return loadCustomProviders(env, read).map((p) => {
    // A model registry overlay provider is configured by its env var, a stored account, or being keyless.
    const configured = p.source === "models.json" ? overlayProviderConfigured(p, env) : typeof env[p.apiKeyEnv] === "string" && env[p.apiKeyEnv]!.length > 0;
    const via = !configured ? "none" : p.keyless === true ? "local" : p.credentialRef !== undefined ? "connect" : "env";
    return {
      vendor: p.id,
      label: p.label,
      defaultModel: p.defaultModel,
      configured,
      via,
    } satisfies TuiModelOption;
  });
}

export function customProviderDefaultModel(
  vendor: string,
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): string | undefined {
  return loadCustomProviders(env, read)
    .find((provider) => provider.id.toLowerCase() === vendor.toLowerCase())
    ?.defaultModel;
}

export function detectAllProviderOptions(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly TuiModelOption[] {
  const builtin: readonly TuiModelOption[] = detectProviders(env).map((p) => ({
    vendor: p.vendor,
    label: p.label,
    defaultModel: p.defaultModel,
    configured: p.configured,
    via: p.via,
    ...(p.authMode !== undefined ? { authMode: p.authMode } : {}),
    ...(p.sharedKey === true ? { sharedKey: true as const } : {}),
    ...(p.credential !== undefined ? { credential: p.credential } : {}),
  }));
  const builtinIds = new Set(builtin.map((o) => o.vendor.toLowerCase()));
  const custom = customProviderOptions(env, read).filter((o) => !builtinIds.has(o.vendor.toLowerCase()));
  return [...builtin, ...custom];
}

/** The model ids that your own provider `id` lists; empty for every other id. */
export function customProviderModels(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  return loadCustomProviders(env).find((provider) => provider.id === id)?.models ?? [];
}

/** Whether the provider `id` of your own is named like a backend of Omega's own, such as `claude`: a chat uses that one. */
export function isShadowedProvider(id: string): boolean {
  const backend = chatProviderCatalogEntryForBackend(id)?.backend;
  return backend !== undefined && backend !== id.trim().toLowerCase();
}

/** The providers of your own that take one of the key variables in `refused`, as their key or in a header, and which one. */
export function declinedCustomProviders(
  refused: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  if (refused.length === 0) return found;
  for (const { id, apiKeyEnv, headers } of loadCustomProviders(env)) {
    const variables = [apiKeyEnv, ...headerVariables(headers)];
    const declined = variables.find((name) => refused.includes(name));
    if (declined !== undefined) found.set(id, declined);
  }
  return found;
}

/** Said beside the command that starts a chat on such a provider: that command uses the key. */
export const declinedKeyNote = (id: string, variable: string): string =>
  `${id} uses the key in ${variable}, which you said no to before`;

/** The variables that are set and that your own provider `id` takes its key from, or sends in a header. */
export function customProviderVariables(
  id: string,
  env: NodeJS.ProcessEnv,
): { readonly key?: string; readonly header?: string } {
  const provider = loadCustomProviders(env).find((added) => added.id === id);
  const isSet = (name: string): boolean => Object.hasOwn(env, name) && Boolean(env[name]?.trim());
  const key = provider?.apiKeyEnv ?? "";
  const header = headerVariables(provider?.headers).find(isSet);
  return { ...(isSet(key) ? { key } : {}), ...(header !== undefined ? { header } : {}) };
}

const headerVariables = (headers: CustomProviderDef["headers"] = {}): readonly string[] =>
  Object.values(headers).map((value) => (typeof value === "string" ? "" : value.env));

/** The providers of your own that list `model`, for a start that names no provider. */
export function customProvidersListing(
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const wanted = model.toLowerCase();
  return loadCustomProviders(env)
    .filter(
      ({ id, defaultModel, models }) =>
        !isShadowedProvider(id) &&
        [defaultModel, ...models].some((listed) => listed.toLowerCase() === wanted),
    )
    .map(({ id }) => id);
}

/**
 * The project's models.json providers that wait for the person's answer, for the picker to list below the others. The id
 * is the label: the entry's own label is text the project chose, and nobody has seen it yet.
 */
export function waitingProviderOptions(
  listed: readonly TuiModelOption[],
  env: NodeJS.ProcessEnv = process.env,
): readonly TuiModelOption[] {
  const known = new Set(listed.map((option) => option.vendor.toLowerCase()));
  return waitingOverlayProviders(env)
    .filter(({ id }) => !known.has(id))
    .map(({ id, defaultModel }) => ({ vendor: id, label: id, defaultModel, configured: false, via: "none", waiting: true }));
}
