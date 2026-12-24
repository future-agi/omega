/**
 * A custom provider with a name that chat already gives a meaning: another name of a built-in backend (`local` and
 * `offline` are echo, `lms` is LM Studio, `claude` is Anthropic). The built-in one answers wherever a backend is named,
 * so the custom one is never reached under that id. That stays so; these notes say it.
 */
import { customProvidersPath } from "../chat/custom-providers/path.js";
import { loadCustomProviders } from "../chat/custom-providers/with-overlay.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog-data.js";
import { loadModelRegistry } from "./model-registry-overlay.js";

/** The note for the provider `id` in `file`, or undefined when chat reaches it under its id. */
export function shadowedProviderNote(id: string, file: string): string | undefined {
  const backend = chatProviderCatalogEntryForBackend(id)?.backend;
  return backend !== undefined && backend !== id.trim().toLowerCase()
    ? `"${id}" is also a name of the built-in ${backend}, and chat uses that one, not your provider in ${file}. To use yours, add it under another id: omega providers add --openai-compatible <url> --id <name>.`
    : undefined;
}

/**
 * The note for a chat whose `--backend`, or `--model <name>/<model>` without one, names a provider the person added and
 * a built-in backend answers. `typed` is that name, or what was typed after `/model`.
 */
export function shadowedProviderInUse(
  typed: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const id = /^\s*([^\s/:]+)/.exec(typed)?.[1]?.toLowerCase() ?? "";
  if (shadowedProviderNote(id, "") === undefined) return undefined;
  const own = loadCustomProviders(env).find((entry) => entry.id.toLowerCase() === id);
  if (own === undefined) return undefined;
  const listed = [...loadModelRegistry({ env }).files]
    .reverse()
    .find((file) => file.doc?.providers?.[id] !== undefined);
  return shadowedProviderNote(
    id,
    own.source === "models.json" && listed !== undefined ? listed.path : customProvidersPath(env),
  );
}
