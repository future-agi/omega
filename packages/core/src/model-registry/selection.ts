/**
 * Selection — the unit of user intent, and the one precedence ladder every surface uses.
 *
 * INVARIANT B: a selection never holds a secret. It holds an ACCOUNT ID. That is precisely why a
 * selection can sync between the TUI and the server while the credential does not.
 *
 * The mental model is one sentence: *pick a model; optionally pick a different one for a specific
 * job.* `ModelPolicy` requires `execution` and every other role falls back to it.
 */
import type { ModelCapabilityKey } from "./capabilities.js";
import type { ModelRef } from "./model-ref.js";
import { formatModelRef } from "./model-ref.js";

export interface ModelSelection {
  readonly ref: ModelRef;
  /** Absent = the user's default account for that provider. NEVER a secret. */
  readonly accountId?: string;
  readonly reasoningEffort?: string;
  /** Narrowing only, at the type level: there is no way to spell a widening override. */
  readonly capabilityOverrides?: Partial<Readonly<Record<ModelCapabilityKey, "no">>>;
  readonly fallbacks?: readonly ModelSelection[];
  readonly degrade?: "allow" | "notify" | "never";
}

export type ModelRole =
  | "execution"
  | "planning"
  | "review"
  | "summarize"
  | "title"
  | "embed"
  | "vision"
  | "cheap";

export const MODEL_ROLES: readonly ModelRole[] = [
  "execution",
  "planning",
  "review",
  "summarize",
  "title",
  "embed",
  "vision",
  "cheap"
];

/** A role→selection map. `execution` is required; every other role defaults to it. */
export type ModelPolicy = Readonly<Partial<Record<ModelRole, ModelSelection>>> & {
  readonly execution: ModelSelection;
};

/** Resolve a role against a policy. Unset roles fall back to `execution`, always. */
export function selectionForRole(policy: ModelPolicy, role: ModelRole): ModelSelection {
  return policy[role] ?? policy.execution;
}

/** The seven layers, highest precedence first. Used by every surface, in this order, always. */
export const SELECTION_PRECEDENCE = [
  "call",
  "conversation",
  "agent",
  "workspace",
  "user",
  "org",
  "house"
] as const;

export type SelectionLayerId = (typeof SELECTION_PRECEDENCE)[number];

export interface SelectionLayer {
  readonly id: SelectionLayerId;
  readonly policy?: ModelPolicy;
}

/**
 * Org policy is also a CEILING, not only a default: allow/deny lists are applied AFTER the ladder
 * resolves, so a personal selection cannot escape an org restriction.
 */
export interface OrgModelPolicy {
  readonly name: string;
  readonly allowedProviders?: readonly string[];
  readonly allowedModels?: readonly string[];
  readonly deniedModels?: readonly string[];
}

export type SelectionOutcome =
  | {
      readonly kind: "resolved";
      readonly selection: ModelSelection;
      readonly role: ModelRole;
      readonly layer: SelectionLayerId;
    }
  | {
      readonly kind: "blocked_by_policy";
      readonly selection: ModelSelection;
      readonly policyName: string;
      readonly reason: string;
    }
  | { readonly kind: "unset" };

function policyBlocks(policy: OrgModelPolicy, ref: ModelRef): string | undefined {
  const canonical = formatModelRef(ref);
  if (policy.deniedModels?.includes(ref.modelId) === true) {
    return `${ref.modelId} is on the denied-models list`;
  }
  if (policy.allowedProviders !== undefined && !policy.allowedProviders.includes(ref.providerId)) {
    return `provider ${ref.providerId} is not in the allowed-providers list`;
  }
  if (policy.allowedModels !== undefined && !policy.allowedModels.includes(ref.modelId)) {
    return `${canonical} is not in the allowed-models list`;
  }
  return undefined;
}

/**
 * Walk the ladder highest-first and return the first layer that names a selection for the role,
 * then apply the org ceiling. A blocked selection is reported by name — it is NEVER silently
 * substituted, because substituting a model choice quietly is the same class of error as a silent
 * fallback.
 */
export function resolveSelection(input: {
  readonly layers: readonly SelectionLayer[];
  readonly role?: ModelRole;
  readonly orgPolicy?: OrgModelPolicy;
}): SelectionOutcome {
  const role = input.role ?? "execution";
  const byId = new Map<SelectionLayerId, ModelPolicy>();
  for (const layer of input.layers) {
    if (layer.policy !== undefined && !byId.has(layer.id)) byId.set(layer.id, layer.policy);
  }
  for (const layerId of SELECTION_PRECEDENCE) {
    const policy = byId.get(layerId);
    if (policy === undefined) continue;
    const selection = selectionForRole(policy, role);
    if (input.orgPolicy !== undefined) {
      const blocked = policyBlocks(input.orgPolicy, selection.ref);
      if (blocked !== undefined) {
        return {
          kind: "blocked_by_policy",
          selection,
          policyName: input.orgPolicy.name,
          reason: blocked
        };
      }
    }
    return { kind: "resolved", selection, role, layer: layerId };
  }
  return { kind: "unset" };
}

/**
 * The house default: today's `OMEGA_AGENT_LOOP_MODEL` default, expressed as a selection so it sits
 * on the same ladder as every user choice. A default, not a limit.
 */
export const HOUSE_DEFAULT_SELECTION: ModelSelection = Object.freeze({
  ref: Object.freeze({ providerId: "google", endpointId: "vertex", modelId: "gemini-3.5-flash" })
});

export const HOUSE_DEFAULT_POLICY: ModelPolicy = Object.freeze({
  execution: HOUSE_DEFAULT_SELECTION
});

/** Build a single-selection policy — the common case, and the one the TUI writes. */
export function policyFromSelection(selection: ModelSelection): ModelPolicy {
  return { execution: selection };
}
