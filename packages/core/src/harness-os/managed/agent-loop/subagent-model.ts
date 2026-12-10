/**
 * Per-subagent model choice for one managed agent-goal task: the shape and allowed-list rules of the
 * shared subagent model policy, applied to canonical `provider/model` refs. Provider resolution is NOT
 * here: a chosen model goes through the executor's one call-layer resolution, like the task's model.
 */
import { parseModelRef, type ModelRef } from "../../../model-registry/model-ref.js";
import { subagentModelNotAllowedMessage } from "../../../subagent-model-messages.js";
import type { SubagentModelPolicy, SubagentModelPolicyMode } from "../../../subagent-model.js";
import type { AgentGoalTaskInput } from "../types.js";

const SUBAGENT_MODEL_ID_MAX_CHARS = 200;
const SUBAGENT_ALLOWED_LIST_MAX = 100;
const SUBAGENT_MODES: readonly SubagentModelPolicyMode[] = ["inherit", "fixed", "allowed-list"];

/** A task's subagent model request after the shape check; `undefined` when the task sent neither field. */
export interface ManagedSubagentModelRequest {
  readonly policy: SubagentModelPolicy;
  readonly modelId?: string;
}

export type ManagedSubagentModelChoice =
  /** Members run on the task's own model (inherit, or allowed-list without an id). */
  | { readonly kind: "parent"; readonly policy: SubagentModelPolicyMode }
  /** Members run on this ref, resolved through the call layer. */
  | { readonly kind: "ref"; readonly policy: SubagentModelPolicyMode; readonly ref: ModelRef }
  | { readonly kind: "denied"; readonly code: "subagent_model_invalid" | "subagent_model_not_allowed"; readonly reason: string };

type Denied = Extract<ManagedSubagentModelChoice, { kind: "denied" }>;

const invalid = (reason: string): Denied => ({ kind: "denied", code: "subagent_model_invalid", reason });

/** Why `value` is not a model ref of the bounded shape, or `undefined` when it is one; `field` names it in the reason. */
function modelIdProblem(value: unknown, field: string): string | undefined {
  if (typeof value !== "string") return `${field} must be a string model ref.`;
  if (value.length === 0) return `${field} must not be empty.`;
  if (value.length > SUBAGENT_MODEL_ID_MAX_CHARS) return `${field} must be at most ${SUBAGENT_MODEL_ID_MAX_CHARS} characters.`;
  if (/\s/u.test(value)) return `${field} must not contain whitespace.`;
  return undefined;
}

/** Shape check over own fields only. `undefined` = neither field was sent (today's behaviour). */
export function readManagedSubagentModelRequest(
  input: AgentGoalTaskInput
): ManagedSubagentModelRequest | Denied | undefined {
  const hasPolicy = Object.hasOwn(input, "subagentModelPolicy") && input.subagentModelPolicy !== undefined;
  const hasId = Object.hasOwn(input, "subagentModelId") && input.subagentModelId !== undefined;
  if (!hasPolicy && !hasId) return undefined;
  const rawId: unknown = hasId ? input.subagentModelId : undefined;
  const idProblem = hasId ? modelIdProblem(rawId, "subagentModelId") : undefined;
  if (idProblem !== undefined) return invalid(idProblem);
  const modelId = rawId as string | undefined;
  if (modelId !== undefined && parseManagedSubagentModelRef(modelId) === undefined) {
    return invalid(`subagentModelId ${modelId} is not a canonical provider/model ref.`);
  }
  if (!hasPolicy) return { policy: { mode: "fixed" }, ...(modelId !== undefined ? { modelId } : {}) };
  const raw: unknown = input.subagentModelPolicy;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return invalid("subagentModelPolicy must be an object, not an array, a null or a primitive value.");
  }
  const mode: unknown = Object.hasOwn(raw, "mode") ? (raw as { readonly mode?: unknown }).mode : undefined;
  if (typeof mode !== "string" || !(SUBAGENT_MODES as readonly string[]).includes(mode)) {
    return invalid("subagentModelPolicy.mode must be inherit, fixed or allowed-list.");
  }
  if (mode === "inherit") {
    if (modelId !== undefined) return invalid("subagentModelId cannot be sent with an inherit subagent model policy.");
    return { policy: { mode: "inherit" } };
  }
  if (mode === "fixed") {
    if (modelId === undefined) return invalid("A fixed subagent model policy requires a subagentModelId.");
    return { policy: { mode: "fixed" }, modelId };
  }
  const modelIds: unknown = Object.hasOwn(raw, "modelIds") ? (raw as { readonly modelIds?: unknown }).modelIds : undefined;
  if (!Array.isArray(modelIds)) return invalid("An allowed-list subagent model policy requires a modelIds array.");
  const length = modelIds.length;
  if (length === 0 || length > SUBAGENT_ALLOWED_LIST_MAX) {
    return invalid(`An allowed-list subagent model policy requires 1 to ${SUBAGENT_ALLOWED_LIST_MAX} modelIds; it sent ${length}.`);
  }
  const listed: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const field = `subagentModelPolicy.modelIds[${index}]`;
    const entry: unknown = Object.hasOwn(modelIds, index) ? (modelIds as unknown[])[index] : undefined;
    const entryProblem = modelIdProblem(entry, field);
    if (entryProblem !== undefined) return invalid(entryProblem);
    const ref = entry as string;
    if (parseManagedSubagentModelRef(ref) === undefined) {
      return invalid(`${field} ${ref} is not a canonical provider/model ref.`);
    }
    listed.push(ref);
  }
  return {
    policy: { mode: "allowed-list", modelIds: listed },
    ...(modelId !== undefined ? { modelId } : {})
  };
}

/** Parse a canonical `provider/model` ref; a bare id or malformed ref is not a choice the host can route. */
export function parseManagedSubagentModelRef(value: string): ModelRef | undefined {
  const parsed = parseModelRef(value, { providerIds: (candidate) => candidate, endpointIds: () => [] });
  return parsed.kind === "ref" ? parsed.ref : undefined;
}

/**
 * Apply the policy against the task's effective model (`parentModel`, a `provider/model` string). The
 * result is either the task's own model, a ref still to be resolved through the call layer, or a denial.
 * An allowed-list denial distinguishes an explicit id from a check of the task's own model.
 */
export function chooseManagedSubagentModel(
  request: ManagedSubagentModelRequest,
  parentModel: string | undefined
): ManagedSubagentModelChoice {
  const policy = request.policy.mode;
  if (policy === "inherit") return { kind: "parent", policy };
  if (policy === "allowed-list") {
    const allowed = (request.policy as Extract<SubagentModelPolicy, { mode: "allowed-list" }>).modelIds;
    if (request.modelId === undefined && parentModel === undefined) {
      return invalid("subagentModelId is required with the allowed-list policy: the task's model has no provider/model route to check against the list.");
    }
    const chosen = (request.modelId ?? parentModel)!;
    if (!allowed.includes(chosen)) {
      return {
        kind: "denied",
        code: "subagent_model_not_allowed",
        reason: subagentModelNotAllowedMessage(chosen, allowed, request.modelId)
      };
    }
    if (request.modelId === undefined) return { kind: "parent", policy };
  }
  const ref = parseManagedSubagentModelRef(request.modelId!);
  if (ref === undefined) {
    return invalid(`The chosen subagent model ${request.modelId!} does not parse as a provider/model ref, so the call layer cannot resolve it.`);
  }
  return { kind: "ref", policy, ref };
}
