/**
 * Providers a person may still name from the public model list although the service closed or moved: what the refusal
 * says instead of "unknown". The same ones as in the core package's `MODELS_DEV_REFUSED_PROVIDERS` (a test compares
 * them), and OpenCode Go, whose old address still answers a program that sends its session header.
 */
import { loadCustomProviders } from "./chat/custom-providers.js";
import { loadModelRegistry } from "./connect/model-registry-overlay.js";
import { goneProviderNamed, goneProviderText, type GoneProvider } from "./gone-provider-names.js";

export type { GoneProvider };

/**
 * What became of the provider `typed` names. `undefined` when it neither closed nor moved, and when the person saved a
 * provider of that name with an address of their own.
 */
export function goneProvider(
  typed: string,
  env: NodeJS.ProcessEnv = process.env,
): GoneProvider | undefined {
  const id = typed.trim().toLowerCase();
  const gone = goneProviderNamed(id);
  return gone === undefined || isSavedProvider(id, env) ? undefined : gone;
}

/** {@link goneProvider} for the vendor of a `vendor:model` or `vendor/model`. */
export function goneProviderOfModel(model: string): GoneProvider | undefined {
  return goneProvider(vendorOfModel(model));
}

/** The vendor part of a `vendor:model` or `vendor/model`; the whole text when it names no model. */
export function vendorOfModel(model: string): string {
  return model.split(/[:/]/u, 1)[0] ?? model;
}

/**
 * The refusal of a name whose service closed or moved, with the next step; `undefined` where {@link goneProvider} is.
 * `then` is what follows after the new address was added, when that is not to chat.
 */
export function goneProviderMessage(
  typed: string,
  env: NodeJS.ProcessEnv,
  notDone = "nothing was run",
  then?: string,
): string | undefined {
  const gone = goneProvider(typed, env);
  return gone === undefined ? undefined : goneProviderText(gone, notDone, then);
}

/** Saved in the providers file or in models.json, there also before a model was added to it. */
function isSavedProvider(id: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return [...loadCustomProviders(env), ...loadModelRegistry({ env }).providers].some(
      (provider) => provider.id.toLowerCase() === id,
    );
  } catch {
    return false; // An unreadable file adds no names; the command's own start reports it.
  }
}
