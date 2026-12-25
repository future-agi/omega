/**
 * What `/cd` checks about the provider this chat runs on, before it moves. The chat goes on in the new folder with the
 * same conversation, so the rules are those of a start there, and one more: the provider must not connect to another
 * address than here unless the person says so.
 */
import {
  connectedAddress,
  loadModelRegistry,
  overlayModelsForVendor,
} from "../connect/model-registry-overlay.js";
import { currentRegistryFileProblem } from "../connect/model-registry-problem.js";
import {
  projectProviderEntries,
  unconfirmedProjectProviders,
  type ProjectProviderEntry,
} from "../connect/project-provider-boundary.js";
import { isOwnProviderInUse } from "../connect/own-provider-in-use.js";
import { modelRuleRefusal } from "../model-policy.js";
import { isAddedBackend } from "./added-provider-model.js";
import { connectedAddresses } from "./custom-providers/connected-address.js";
import { loadCustomProviders } from "./custom-providers/load.js";
import type { CustomProviderDef } from "./custom-providers/types.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { chatProviderBackendId, chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { requestedChatBackend } from "./requested-backend.js";
import { valueAfter } from "./utils.js";

/** What this chat runs on now, which `/model` may have changed since the launch. */
export interface CdRoute {
  readonly backend: string;
  /** The provider's name for the managed policy, where it is not the backend's. */
  readonly provider?: string;
  readonly model: string;
  /** `/model` chose it: the launch arguments do not name it. */
  readonly chosen?: boolean;
}

/** The route the relaunch has to name, because the launch arguments name another backend or none for a provider of a file. */
export function routeToCarry(
  launchArgs: readonly string[],
  route: CdRoute | undefined,
  current: string,
  env: NodeJS.ProcessEnv,
): CdRoute | undefined {
  if (route === undefined || route.backend === "echo") return undefined;
  // No file may list it any more: checkCdProvider says so, and the chat does not start on another one.
  const fromFile =
    chatProviderCatalogEntryForBackend(route.backend) === undefined ||
    ownProvider(route.backend, env) !== undefined ||
    loadModelRegistry({ env, projectRoot: current }).providers.some(
      ({ id }) => id === route.backend,
    );
  if (route.chosen === true || isOwnProviderInUse(route.backend)) return route;
  const launched = requestedChatBackend(launchArgs);
  if (launched === undefined) return fromFile ? route : undefined;
  return chatProviderBackendId(launched) === route.backend ? undefined : route;
}

export interface CdProviderCheck {
  /** Why the chat cannot go on in the new folder, as the end of "Not moved: ". */
  readonly refusal?: { readonly reason: string; readonly why: string };
  /** What the person has to agree to first: the entry of the new folder's models.json, and what differs from here. */
  readonly ask?: { readonly entry?: ProjectProviderEntry; readonly text: string };
  /** What the new folder's file and the person's own say about the provider now; another value is another provider. */
  readonly seen?: string;
  /** Its entry there is not in use until the person confirms it. */
  readonly waits?: boolean;
}

/** Whether the chat that `args` start can go on in `target`. */
export function checkCdProvider(input: {
  readonly args: readonly string[];
  readonly route: CdRoute | undefined;
  readonly current: string;
  readonly target: string;
  readonly env: NodeJS.ProcessEnv;
  /** The environment of this chat here, when it runs in another profile there. */
  readonly envHere?: NodeJS.ProcessEnv;
}): CdProviderCheck {
  const { args, route, current, target, env } = input;
  const policy = route !== undefined ? policyRefusal(route, env) : undefined;
  if (policy !== undefined) return { refusal: { reason: "not-permitted", why: policy } };

  const named = valueAfter(args, "--backend") ?? route?.backend;
  if (named === undefined) return {};
  const id = chatProviderBackendId(named);
  // The id of a built-in provider is not free for a file.
  if (chatProviderCatalogEntryForBackend(id) !== undefined) return {};
  const there = connection(id, target, env);
  const now = connection(id, current, input.envHere ?? env);
  if (there.address === undefined) {
    if (now.address === undefined) {
      const mistake = currentRegistryFileProblem(id, { env: input.envHere ?? env });
      const why =
        mistake !== undefined
          ? `this chat runs on provider ${id}, which cannot be used now. ${mistake} Then /cd again, or switch to another one with /model first.`
          : `this chat runs on provider ${id}, which is no longer set up. Add it again (omega providers add) or switch to another one with /model, then /cd again.`;
      return { refusal: { reason: "provider-not-set-up", why } };
    }
    const why =
      there.fileErrors !== undefined
        ? `this chat runs on provider ${id}, and the .omega/models.json of ${target} has errors: ${there.fileErrors}. Fix that file first (omega models validate), then /cd again.`
        : `this chat runs on provider ${id}, which only the .omega/models.json of ${current} defines, so it could not start in ${target}. Switch to another one with /model, or add ${id} there or to your own models.json, then /cd again.`;
    return { refusal: { reason: "provider-not-there", why } };
  }
  const { entry } = there;
  const notUsed = (why: string): CdProviderCheck => ({
    refusal: {
      reason: "provider-not-used-there",
      why: `${why}, or switch to another one with /model, then /cd again.`,
    },
  });
  if (entry?.conflict !== undefined)
    return notUsed(`provider ${id} is not used in ${target}: ${entry.conflict}`);
  if (!there.hasModels)
    return notUsed(`provider ${id} has no models in ${target}. Give it a "defaultModel" there`);
  if (there.keyVariable !== undefined && (env[there.keyVariable]?.trim() ?? "") === "")
    return notUsed(
      `provider ${id} reads its key from $${there.keyVariable} in ${target}, and that is not set. Set it and start Omega again`,
    );

  const seen = entry?.digest ?? there.address;
  const { waits } = there;
  // The file here may have changed since the chat connected.
  const connected = connectedAddresses(id);
  const here =
    connected.length > 0 ? connected : now.address !== undefined && !now.waits ? [now.address] : [];
  const others = here.filter((address) => address !== there.address);
  if (!waits && here.length > 0 && others.length === 0) return { seen, waits };
  const differs = others.length > 0 ? ` Here it connects to ${others.join(" and ")}.` : "";
  return {
    seen,
    waits,
    ask: {
      ...(entry !== undefined ? { entry } : {}),
      text: `This chat runs on provider ${id}, which connects to ${there.address} in ${target}.${differs} The conversation would go there.`,
    },
  };
}

/**
 * Whether the provider that `args` name comes from the models.json of `target` and starts there in `env`. With `asTrusted`,
 * whether it will after a yes to the trust question. A start in this process reads the file of the current folder instead.
 */
export function folderProviderStarts(
  args: readonly string[],
  target: string,
  env: NodeJS.ProcessEnv,
  asTrusted: boolean,
): boolean {
  const named = valueAfter(args, "--backend");
  if (named === undefined) return false;
  const id = chatProviderBackendId(named);
  if (chatProviderCatalogEntryForBackend(id) !== undefined) return false;
  const { entry, hasModels, keyVariable, waits } = connection(id, target, env);
  if (entry === undefined || entry.conflict !== undefined || entry.storedKey === true) return false;
  if (!hasModels || (keyVariable !== undefined && !env[keyVariable]?.trim())) return false;
  // In a trusted folder one that waits has a question of its own.
  return asTrusted || !waits || directoryTrustAllowsRelaxations({ workspaceRoot: target, env });
}

interface Connection {
  /** Where its requests go once it is in use; undefined when no file defines it. */
  readonly address?: string;
  readonly entry?: ProjectProviderEntry;
  readonly hasModels: boolean;
  /** The variable its key is read from. */
  readonly keyVariable?: string;
  /** The entry is not in use until the person confirms it. */
  readonly waits: boolean;
  /** Why the folder's models.json could not be read. */
  readonly fileErrors?: string;
}

function connection(id: string, folder: string, env: NodeJS.ProcessEnv): Connection {
  // One of the person's own providers.json is the one used, whatever a models.json says.
  const own = ownProvider(id, env);
  if (own !== undefined)
    return {
      address: connectedAddress(own.baseUrl ?? ""),
      hasModels: true,
      waits: false,
      ...(own.keyless !== true ? { keyVariable: own.apiKeyEnv } : {}),
    };
  const registry = loadModelRegistry({ env, projectRoot: folder });
  const provider = registry.providers.find((candidate) => candidate.id === id);
  const errors = registry.files.find(({ layer }) => layer === "project")?.errors ?? [];
  if (provider === undefined)
    return {
      hasModels: false,
      waits: false,
      ...(errors.length > 0 ? { fileErrors: errors.join("; ") } : {}),
    };
  const entry = projectProviderEntries(folder, env).find((candidate) => candidate.id === id);
  const { auth } = provider;
  return {
    address: entry?.baseUrl ?? connectedAddress(provider.baseUrl),
    ...(entry !== undefined ? { entry } : {}),
    hasModels:
      provider.defaultModel !== undefined || overlayModelsForVendor(id, registry).length > 0,
    ...(auth !== undefined && "env" in auth ? { keyVariable: auth.env } : {}),
    waits:
      entry !== undefined &&
      entry.conflict === undefined &&
      (!directoryTrustAllowsRelaxations({ workspaceRoot: folder, env }) ||
        unconfirmedProjectProviders(folder, env).some((waiting) => waiting.id === id)),
  };
}

function ownProvider(id: string, env: NodeJS.ProcessEnv): CustomProviderDef | undefined {
  return loadCustomProviders(env).find((own) => own.id.toLowerCase() === id);
}

/** The managed policy's refusal of `route`. A start checks it again; this one keeps the chat open. */
function policyRefusal(
  { backend, provider, model }: CdRoute,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const added = isAddedBackend(backend, env) || undefined;
  const refusal = modelRuleRefusal(env, model, provider ?? backend, undefined, added);
  return refusal !== undefined &&
    modelRuleRefusal(env, model, backend, undefined, added) !== undefined
    ? refusal
    : undefined;
}
