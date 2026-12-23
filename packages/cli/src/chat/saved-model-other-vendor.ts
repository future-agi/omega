/**
 * The one case in which the person's saved model does not go to a project that names only another provider: the
 * provider can only refuse it.
 *
 * A hand-written `.omega/chat.config.json` with a backend and no model runs with the model of the person's own settings,
 * because many backends take any name: a gateway, OpenRouter, a server at an own address. A provider that sells only its
 * own models, asked at its own address for another vendor's model, cannot answer. There the provider's default is used,
 * and the start says so (`chat/default-model-notice.ts`).
 */
import { resolveOneKeyGateway } from "@omega/core";
import { loadModelRegistry, overlayModelsForVendor } from "../connect/model-registry-overlay.js";
import { bundledCatalogForVendor, catalogModelIdsForVendor } from "../connect/models-dev.js";
import type { ConnectVendor } from "../connect/store.js";
import { chatProviderVendor } from "./provider-catalog.js";
import type { ChatConfig } from "./config.js";

/** Vendors whose catalogue lists only models they make themselves, so an id in one of these lists names its maker. */
const MAKERS = ["anthropic", "openai", "google", "xai", "deepseek", "moonshot", "zai"] as const;

/**
 * Providers that serve only their own models at a fixed address: whose models they are, whose models they may serve as
 * well, and the variables that send their requests to another address. Add a provider only when it is sure to refuse
 * every other maker's models; one that is not here gets the person's model, as before.
 */
const FIXED_PROVIDERS: Partial<
  Record<
    ConnectVendor,
    {
      readonly maker: (typeof MAKERS)[number];
      readonly alsoServes?: readonly string[];
      readonly addressVariables: readonly string[];
    }
  >
> = {
  anthropic: { maker: "anthropic", addressVariables: ["ANTHROPIC_BASE_URL"] },
  openai: { maker: "openai", addressVariables: ["OPENAI_BASE_URL"] },
  "openai-chatgpt": { maker: "openai", addressVariables: ["OPENAI_BASE_URL"] },
  // Not sure to refuse a Claude model on every sign-in route, so the person's choice of one stays.
  google: { maker: "google", alsoServes: ["anthropic"], addressVariables: [] },
  xai: { maker: "xai", addressVariables: [] },
};

/** True only when the catalogue lists `model` for another maker and not for `backend`, and `backend` is at its own address. */
export function onlyAnotherVendorServes(
  model: string,
  backend: string,
  where: { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv },
): boolean {
  const vendor = chatProviderVendor(backend);
  const fixed = vendor !== undefined ? FIXED_PROVIDERS[vendor] : undefined;
  if (vendor === undefined || fixed === undefined) return false;
  const id = model.trim();
  // Whose model it is comes from the catalogue shipped with Omega alone: `catalogModelIdsForVendor` also holds what the
  // vendor's address answered last, and behind a proxy that can be every vendor's models. To keep the model, any list will do.
  const made = (maker: string) => bundledCatalogForVendor(maker)?.models.includes(id) === true;
  const mayServe = (maker: string) => made(maker) || catalogModelIdsForVendor(maker).includes(id);
  if ([fixed.maker, ...(fixed.alsoServes ?? [])].some(mayServe)) return false;
  if (!MAKERS.some((maker) => maker !== fixed.maker && made(maker))) return false;
  return hasStandardAddress(vendor, id, fixed.addressVariables, where);
}

/** False when a setting may send the vendor's requests elsewhere, or the person's models.json gives it this model. */
function hasStandardAddress(
  vendor: ConnectVendor,
  model: string,
  addressVariables: readonly string[],
  where: { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv },
): boolean {
  const { env, workspaceRoot } = where;
  if (addressVariables.some((name) => Boolean(env[name]?.trim()))) return false;
  try {
    // Without a key for the vendor, a one-key gateway takes the request, with any model name.
    if (resolveOneKeyGateway(env).configured) return false;
    const added = loadModelRegistry({ env, projectRoot: workspaceRoot });
    return (
      !added.providers.some((provider) => provider.id === vendor) &&
      !overlayModelsForVendor(vendor, added).some((entry) => entry.id === model)
    );
  } catch {
    return false;
  }
}

// The user's model a merged config left out, and the backend it was left out for.
const leftOutModels = new WeakMap<
  ChatConfig,
  { readonly model: string; readonly backend: string }
>();

/** Keep the left-out model with the merged config, for the line at the start. */
export function recordLeftOutModel(merged: ChatConfig, model: string, backend: string): void {
  leftOutModels.set(merged, { model, backend });
}

/** The person's saved model that this config left out for `vendor`, once: a session says it at its start only. */
export function takeLeftOutModel(
  config: ChatConfig | undefined,
  vendor: ConnectVendor,
): string | undefined {
  const leftOut = config !== undefined ? leftOutModels.get(config) : undefined;
  if (config === undefined || leftOut === undefined) return undefined;
  if (chatProviderVendor(leftOut.backend) !== vendor) return undefined;
  leftOutModels.delete(config);
  return leftOut.model;
}
