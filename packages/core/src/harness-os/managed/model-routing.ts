import { createHash } from "node:crypto";

import type { OmegaModelPrice } from "../../spend-budget.js";
import { ManagedAgentError } from "./errors.js";
import {
  OMEGA_MANAGED_MODEL_ROUTING_RECEIPT_PROTOCOL,
  type ManagedBudgetLimit,
  type ManagedEffectiveModelRouting,
  type ManagedModelRoutingHardLimits,
  type ManagedModelRoutingIdentity,
  type ManagedModelRoutingRate,
  type ManagedModelRoutingReceipt
} from "./types.js";

export interface ManagedModelRoutingConfiguration extends ManagedModelRoutingIdentity {
  /** The daemon's resolved, structured authoritative rate table. */
  readonly priceTable: Readonly<Record<string, OmegaModelPrice>>;
  /** A strict route has no canary or alternate/fallback physical provider. */
  readonly canary?: false;
}

/** Verify the configured model against the physical adapter's declaration, if present. */
export function verifyManagedRoutingModel(configuredModel: string, declaredModel: string | undefined): string {
  if (declaredModel !== undefined && declaredModel !== configuredModel) {
    throw routingError("model_mismatch", "Configured managed model route does not match the model declared by the physical provider adapter.");
  }
  return declaredModel ?? configuredModel;
}

export function createManagedEffectiveModelRouting(input: {
  readonly routing: ManagedModelRoutingConfiguration;
  readonly agentId: string;
  readonly processId: string;
  readonly deploymentVersion: number;
  readonly budget: ManagedBudgetLimit | undefined;
  readonly actualProviderId: string;
  /** The physical adapter's route model, or its request model if it declares no route model. */
  readonly actualModelId?: string | undefined;
  readonly honorsMaxOutputTokens: boolean | undefined;
  readonly hasHardInputEstimator: boolean;
}): ManagedEffectiveModelRouting {
  const routing = normalizeRouting(input.routing);
  if (input.actualProviderId !== routing.providerId) {
    throw routingError("provider_mismatch", "Configured managed model route does not match the physical provider adapter.");
  }
  const model = verifyManagedRoutingModel(routing.model, input.actualModelId);
  if (input.honorsMaxOutputTokens !== true) {
    throw routingError("output_cap_unsupported", "Managed model route does not enforce maxOutputTokens provider-side.");
  }
  if (!input.hasHardInputEstimator) {
    throw routingError("hard_input_estimator_missing", "Managed model route has no provider-owned hard input-token estimator.");
  }
  const hardLimits = hardLimitsFor(input.budget, routing.providerId);
  const rates = normalizedRates(routing.priceTable);
  if (!rates.some((rate) => rate.providerId === routing.providerId)) {
    throw routingError("price_unknown", "Managed model route has no positive price-table rate for its physical provider.");
  }
  if (!positiveSafeInteger(input.deploymentVersion) || !boundedText(input.processId)) {
    throw routingError("deployment_identity_invalid", "Managed model route has an invalid deployment identity.");
  }
  if (!boundedText(input.agentId)) {
    throw routingError("agent_identity_invalid", "Managed model route has an invalid agent identity.");
  }
  return {
    schemaVersion: OMEGA_MANAGED_MODEL_ROUTING_RECEIPT_PROTOCOL,
    source: "daemon_runtime",
    live: true,
    backend: routing.backend,
    provider: routing.provider,
    model,
    providerId: routing.providerId,
    agentId: input.agentId,
    processId: input.processId,
    deploymentVersion: input.deploymentVersion,
    hardLimits,
    priceTable: { sha256: hashCanonical(rates), rates }
  };
}

export function createManagedModelRoutingReceipt(input: {
  readonly taskId: string;
  readonly effective: ManagedEffectiveModelRouting;
}): ManagedModelRoutingReceipt {
  if (!boundedText(input.taskId)) {
    throw routingError("task_identity_invalid", "Managed model route has an invalid task identity.");
  }
  const body = { ...input.effective, taskId: input.taskId };
  return {
    ...body,
    integrity: { algorithm: "sha256", hash: hashCanonical(body) }
  };
}

function hardLimitsFor(budget: ManagedBudgetLimit | undefined, providerId: string): ManagedModelRoutingHardLimits {
  const maxTokens = budget?.maxTokens;
  const maxCostUsd = budget?.maxCostUsd;
  const maxWallMs = budget?.maxWallMs;
  if (!positiveSafeInteger(maxTokens) || !positiveFinite(maxCostUsd) || !boundedWallMs(maxWallMs)) {
    throw routingError(
      "hard_limits_missing",
      "Managed model routing requires positive perTask.maxTokens, perTask.maxCostUsd, and perTask.maxWallMs."
    );
  }
  return {
    maxRunTokens: true,
    maxRunCostUsd: true,
    maxTokens,
    maxCostUsd,
    perTask: { maxWallMs },
    honorsMaxOutputTokens: true,
    hardInputEstimator: {
      identity: `provider-hard-input-estimator/v1:${providerId}`,
      providerId
    },
    deadlineAbort: {
      enforced: true,
      deadlineOrigin: "task_created_at",
      abortsInFlight: true,
      terminalStatus: "failed",
      failureCode: "budget_exceeded",
      retriesAfterDeadline: false
    }
  };
}

function normalizeRouting(value: ManagedModelRoutingConfiguration): ManagedModelRoutingConfiguration {
  if (Boolean((value as { readonly canary?: unknown }).canary) || !boundedText(value.backend) || !boundedText(value.provider) ||
      !boundedText(value.model) || !boundedText(value.providerId) || value.backend === "canary" ||
      value.provider === "canary" || value.model === "canary") {
    throw routingError("routing_identity_invalid", "Managed model routing identity is missing, canary, or non-canonical.");
  }
  return value;
}

function normalizedRates(table: Readonly<Record<string, OmegaModelPrice>>): readonly ManagedModelRoutingRate[] {
  return Object.entries(table)
    .filter(([, rate]) => positiveFinite(rate?.inputPerMillionUsd) && positiveFinite(rate?.outputPerMillionUsd))
    .map(([providerId, rate]) => ({
      providerId,
      inputPerMillionUsd: rate.inputPerMillionUsd,
      outputPerMillionUsd: rate.outputPerMillionUsd
    }))
    .sort((left, right) => compareCanonicalProviderIds(left.providerId, right.providerId));
}

/** Keep receipt ordering independent of the daemon or SDK host locale. */
function compareCanonicalProviderIds(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function boundedText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() &&
    Buffer.byteLength(value, "utf8") <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function boundedWallMs(value: unknown): value is number {
  return positiveSafeInteger(value) && value <= 2_147_483_647;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashCanonical(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonicalize(source[key])]));
  }
  return value;
}

function routingError(code: string, message: string): ManagedAgentError {
  return new ManagedAgentError("budget_exceeded", message, { routingCode: code });
}
