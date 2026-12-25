import { defaultModelForVendor } from "../connect/backend.js";
import type { ConnectCredential, ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { asksOwnServer } from "./config.js";
import { insteadOfDefault, isRefusedDefaultModel } from "./default-model-notice.js";
import { checkManagedModelPolicy, loadManagedSettings } from "./managed-settings.js";
import { defaultModelIn190, oldDefaultModel } from "./old-default-models.js";

/** Whether the managed settings of this machine allow `model`. */
export function isAllowed(vendor: string, model: string, env: NodeJS.ProcessEnv): boolean {
  const managed = loadManagedSettings(env);
  return (
    managed.failClosed !== true && checkManagedModelPolicy(managed.settings, model, vendor).allowed
  );
}

/**
 * The default before the one of now, or the model that the person took in its place, and why a start uses it: at once, or
 * only after the provider has refused the default.
 */
export interface EarlierDefault {
  readonly model: string;
  readonly because:
    | "own address"
    | "taken instead"
    | "refused before"
    | "not allowed"
    | "if refused";
}

/** The earlier default that a start on `vendor` can use for `standard`, its default now, when nobody has named a model. */
export function earlierDefault(
  vendor: ConnectVendor,
  standard: string,
  env: NodeJS.ProcessEnv,
): EarlierDefault | undefined {
  const profile = VENDOR_PROFILES[vendor];
  if ((env[profile.modelEnv]?.trim() ?? "") !== "") return undefined;
  const instead = insteadOfDefault(vendor, standard, env);
  if (instead !== undefined && isAllowed(vendor, instead, env))
    return { model: instead, because: "taken instead" };
  const model = defaultModelIn190(vendor);
  const old = model === undefined ? undefined : oldDefaultModel(vendor, model);
  const own = asksOwnServer(vendor, env);
  if (
    standard !== profile.defaultModel ||
    model === undefined ||
    old === undefined ||
    (old.ended && !own) ||
    !isAllowed(vendor, model, env)
  )
    return undefined;
  if (own) return { model, because: "own address" };
  if (isRefusedDefaultModel(vendor, standard, env)) return { model, because: "refused before" };
  return { model, because: isAllowed(vendor, standard, env) ? "if refused" : "not allowed" };
}

/** `standard`, the default now, or the one before it when a start on `vendor` goes to that one at once. */
export function defaultAtStart(
  vendor: ConnectVendor,
  standard: string,
  env: NodeJS.ProcessEnv,
): string {
  const earlier = earlierDefault(vendor, standard, env);
  return earlier === undefined || earlier.because === "if refused" ? standard : earlier.model;
}

/**
 * The model that a start on `vendor` uses when no flag and no settings name one. Every text that names this model before the
 * chat runs asks here, so that it says what the chat then does.
 */
export function startModel(
  vendor: ConnectVendor,
  authMode: ConnectCredential["authMode"] | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const named = env[VENDOR_PROFILES[vendor].modelEnv]?.trim();
  return named || defaultAtStart(vendor, defaultModelForVendor(vendor, authMode), env);
}
