import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { valueAfter } from "./utils.js";

/**
 * The backend a chat launch asked for: `--backend`, else the vendor of a `--model <vendor>/<model>` route
 * (`--model openai/gpt-4o-mini` asks for openai). Undefined when the launch named neither, or the prefix is not
 * a chat backend (an OpenRouter-style id such as `meta-llama/llama-3` under some other backend).
 *
 * A failure message names this backend, never the offline echo model the resolver falls back to while nothing
 * is resolved.
 */
export function requestedChatBackend(args: readonly string[]): string | undefined {
  const backend = valueAfter(args, "--backend")?.trim();
  if (backend !== undefined && backend.length > 0) {
    return backend;
  }
  const model = valueAfter(args, "--model")?.trim();
  const slash = model?.indexOf("/") ?? -1;
  if (model === undefined || slash <= 0) {
    return undefined;
  }
  return chatProviderCatalogEntryForBackend(model.slice(0, slash))?.backend;
}
