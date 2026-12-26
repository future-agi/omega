// Native providers for parsed JSON entries, shared by declared-capability and companion-code projects.
import { EchoModelProvider, ProviderRegistry, type ModelProvider } from "@omega/core";
import { studioModelLeg } from "../keys/model-leg.js";
import { CORE_ONE_KEY_ROUTE_AVAILABLE, studioModelProvider, studioVendorCredentialRefusal } from "../keys/one-key.js";

/**
 * Echo, the runtime's default, and a provider for each `vendor:model` spec the entries' agents name; an unknown route is
 * left to the contract. A missing vendor credential gets Studio's refusing provider, not a load error, until its key comes.
 */
export function modelProviders(specs: readonly unknown[]): ProviderRegistry {
  const models = new Set<string>();
  for (const spec of specs) collectModels(spec, models);
  const providers = new StudioModelProviders();
  providers.register(new EchoModelProvider());
  for (const model of models) {
    if (!model.includes(":")) continue;
    try { providers.make(model); } catch { /* the agent's contract names the model it has no provider for */ }
  }
  return providers;
}

/**
 * A project of JSON files is loaded once and its key may come later, pasted into Studio: whether a model has one, and which
 * way its calls go with it, is asked again whenever a run takes its provider. A key given counts for the next run, and one
 * forgotten is missed in Studio's words.
 */
class StudioModelProviders extends ProviderRegistry {
  private readonly made = new Map<string, { readonly provider: ModelProvider; readonly way: string }>();

  make(model: string): void {
    const way = wayNow(model), provider = studioModelProvider(model);
    this.made.set(model, { provider, way });
    this.register(provider);
  }

  override get(id: string): ModelProvider {
    const provider = super.get(id), made = this.made.get(id);
    if (made === undefined || made.provider !== provider || made.way === wayNow(id)) return provider;
    try { this.make(id); } catch { return provider; }
    return super.get(id);
  }
}

/** Why the model has no key now, else whether its calls go to the vendor or through the gateway. */
const wayNow = (model: string): string => studioVendorCredentialRefusal(model, process.env)
  ?? studioModelLeg(model, process.env, CORE_ONE_KEY_ROUTE_AVAILABLE) ?? "";

/** The `model` of every agent spec inside a parsed JSON entry (an object with `instructions` and `model`). */
function collectModels(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) { for (const item of value) collectModels(item, into); return; }
  if (typeof value !== "object" || value === null) return;
  const record = value as Record<string, unknown>;
  if (typeof record.model === "string" && typeof record.instructions === "string") into.add(record.model);
  for (const item of Object.values(record)) collectModels(item, into);
}
