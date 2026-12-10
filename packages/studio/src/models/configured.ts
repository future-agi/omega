import { configuredModels, type ConfiguredModel, type ProviderRegistry } from "@omega/core";

/** The loaded execution's registrations, or its worker-produced catalogue; first registry wins. */
export function studioConfiguredModels(
  fixture: { readonly app?: unknown; readonly runnerOptions?: { readonly runtime?: unknown } } | undefined
): readonly ConfiguredModel[] {
  const app = fixture?.app as { readonly studioConfiguredModels?: readonly ConfiguredModel[];
    readonly providers?: ProviderRegistry; readonly runtime?: { readonly providers?: ProviderRegistry } } | undefined;
  if (app?.studioConfiguredModels !== undefined) return app.studioConfiguredModels;
  const runner = fixture?.runnerOptions?.runtime as { readonly providers?: ProviderRegistry } | undefined;
  const found = new Map<string, ConfiguredModel>();
  for (const registry of [app?.providers, app?.runtime?.providers, runner?.providers]) {
    if (typeof registry?.list !== "function") continue;
    for (const model of configuredModels(registry)) if (!found.has(model.id)) found.set(model.id, model);
  }
  return [...found.values()];
}
