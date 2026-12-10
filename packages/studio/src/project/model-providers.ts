// Native providers for parsed JSON entries, shared by declared-capability and companion-code projects.
import type { ModelProvider } from "@omega/core";
import { studioModelProvider } from "../keys/one-key.js";

/**
 * Providers for the `vendor:model` specs the entries' agents name; an unknown route is left to the contract.
 * A missing vendor credential gets Studio's refusing provider, not a load error. Echo remains the runtime default.
 */
export function modelProviders(specs: readonly unknown[]): ModelProvider[] {
  const models = new Set<string>();
  for (const spec of specs) collectModels(spec, models);
  const providers: ModelProvider[] = [];
  for (const model of models) {
    if (!model.includes(":")) continue;
    try { providers.push(studioModelProvider(model)); } catch { /* the agent's contract names the model it has no provider for */ }
  }
  return providers;
}

/** The `model` of every agent spec inside a parsed JSON entry (an object with `instructions` and `model`). */
function collectModels(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) { for (const item of value) collectModels(item, into); return; }
  if (typeof value !== "object" || value === null) return;
  const record = value as Record<string, unknown>;
  if (typeof record.model === "string" && typeof record.instructions === "string") into.add(record.model);
  for (const item of Object.values(record)) collectModels(item, into);
}
