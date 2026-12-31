/**
 * The backend of a provider for a model name as a person typed it, with `--model`, `/model` or the provider's own variable
 * (`OMEGA_OPENAI_MODEL`). Most providers know an id only in their own capitals, so the name goes on in that spelling. A name
 * that must stay as it is (`exactModel`) is not touched.
 */
import { modelIdAsProviderSpells } from "../providers/typed-model-id.js";
import {
  resolveConnectBackend as connectBackend,
  type ConnectBackendResolution,
  type ResolveConnectBackendOptions,
} from "./backend.js";
import { MODEL_ENV } from "./vendor-metadata.js";

export async function resolveConnectBackend(
  options: ResolveConnectBackendOptions,
): Promise<ConnectBackendResolution> {
  const env = options.env ?? process.env;
  const typed = options.model ?? (env[MODEL_ENV[options.vendor]]?.trim() || undefined);
  if (typed === undefined || options.exactModel === true) return await connectBackend(options);
  const model = modelIdAsProviderSpells(options.vendor, typed, env);
  return await connectBackend(model === typed ? options : { ...options, model });
}
