import type { ProviderRegistry } from "./models.js";
import { refusalRecord } from "./refusal-envelope.js";
import { markCoreRefusal } from "./refusal-provenance.js";

export type ModelUnavailableReason = "no_credentials" | "not_in_catalogue" | "provider_unavailable";
export interface ConfiguredModel {
  readonly id: string;
  readonly provider: string;
  readonly displayName: string;
  readonly available: boolean;
  readonly reason?: ModelUnavailableReason;
}

export class OmegaModelSelectionError extends Error {
  readonly code: "model_unknown" | "model_unavailable";
  readonly model: string;
  /** The run field whose model selection was refused. */
  readonly field: "model" | "subagentModelId";
  readonly reason?: ModelUnavailableReason;
  readonly hint: string;

  constructor(code: "model_unknown" | "model_unavailable", model: string, hint: string, reason?: ModelUnavailableReason,
    field: OmegaModelSelectionError["field"] = "model") {
    super(code === "model_unknown" ? unknownModelMessage(model, hint, field) : `Unavailable model "${model}". ${hint}`);
    this.name = "OmegaModelSelectionError";
    this.code = code;
    this.model = model;
    this.field = field;
    this.hint = hint;
    if (reason !== undefined) this.reason = reason;
  }
}

/** Formats an unknown-model refusal for the SDK and Studio HTTP API. */
export function unknownModelMessage(model: string, hint: string, field: OmegaModelSelectionError["field"]): string {
  return `Unknown ${field} "${model}". ${hint}`;
}

export function configuredModels(providers: ProviderRegistry): ConfiguredModel[] {
  return providers.list().map((id) => ({
    id,
    provider: id.split(/[:/]/, 1)[0] ?? id,
    displayName: id,
    available: true
  }));
}

export function validateModelSelection(model: string, configured: readonly ConfiguredModel[],
  field: OmegaModelSelectionError["field"] = "model"): ConfiguredModel {
  const selected = configured.find((entry) => entry.id === model);
  if (!selected) {
    const ids = configured.slice(0, 5).map((entry) => entry.id).join(", ");
    const hint = ids ? `Choose a configured model: ${ids}.` : "No models configured; register a model provider first.";
    throw markCoreRefusal(new OmegaModelSelectionError("model_unknown", model, hint, undefined, field), refusalRecord({
      kind: "setup", code: "WORKFLOW_MODEL_UNKNOWN", cause: `The model "${model}" is not one of the configured models.`,
      next: ids ? hint : "Register a model provider, then select one of its models.", docs: "https://docs.futureagi.com/docs/omega/reference/refusals#workflow_model_unknown"
    }));
  }
  if (!selected.available) {
    const next = `Configure credentials or provider access for "${model}" before selecting it.`;
    throw markCoreRefusal(new OmegaModelSelectionError("model_unavailable", model, next, selected.reason, field), refusalRecord({
      kind: "setup", code: "WORKFLOW_MODEL_UNAVAILABLE", cause: `The model "${model}" is configured but cannot be used: ${selected.reason ?? "provider_unavailable"}.`,
      next, docs: "https://docs.futureagi.com/docs/omega/reference/refusals#workflow_model_unavailable"
    }));
  }
  return selected;
}
