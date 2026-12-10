import { StudioProtocolError } from "./errors.js";
import type { JsonObject } from "./json.js";

/** The same model-id syntax as call-try; absence keeps the entry's configured selection. */
export function parseStudioRunModel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > 200 || /\s/.test(value)) {
    throw new StudioProtocolError("invalid_run", "model must be 1 to 200 characters with no whitespace", 400, { field: "model" });
  }
  return value;
}

/** The reasoning efforts a Studio run may ask for; the run sends it as its `modelSettings.reasoningEffort`. */
export const STUDIO_REASONING_EFFORTS = ["low", "medium", "high"] as const;
export type StudioReasoningEffort = (typeof STUDIO_REASONING_EFFORTS)[number];

/** Where the server keeps a run's requested effort (`metadata.studioReasoningEffort`): written by the server only. */
export const STUDIO_REASONING_EFFORT_METADATA_KEY = "studioReasoningEffort";

/** A run's `reasoningEffort`: absent sends nothing; anything but low, medium or high is refused. */
export function parseStudioReasoningEffort(value: unknown): StudioReasoningEffort | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(STUDIO_REASONING_EFFORTS as readonly string[]).includes(value)) {
    throw new StudioProtocolError("invalid_run", "reasoningEffort must be low, medium or high", 400, { field: "reasoningEffort" });
  }
  return value as StudioReasoningEffort;
}

/** The effort a run's metadata holds (own field only), or undefined when it holds none. */
export function studioReasoningEffortOf(metadata: Readonly<Record<string, unknown>> | undefined): StudioReasoningEffort | undefined {
  if (metadata === undefined || metadata === null || !Object.hasOwn(metadata, STUDIO_REASONING_EFFORT_METADATA_KEY)) return undefined;
  const value = metadata[STUDIO_REASONING_EFFORT_METADATA_KEY];
  return typeof value === "string" && (STUDIO_REASONING_EFFORTS as readonly string[]).includes(value) ? value as StudioReasoningEffort : undefined;
}

/**
 * How a run's subagents choose their model. `inherit`: they run on the model of the agent that starts them. `fixed`:
 * they all run on `subagentModelId`. `allowed-list`: they run on `subagentModelId` (or, without one, the parent's
 * model), which must be one of `modelIds`.
 */
export type StudioSubagentModelPolicy =
  | { readonly mode: "inherit" }
  | { readonly mode: "fixed" }
  | { readonly mode: "allowed-list"; readonly modelIds: readonly string[] };

/** The subagent model policy modes, in the order the protocol names them. */
export const STUDIO_SUBAGENT_MODEL_POLICY_MODES = ["inherit", "fixed", "allowed-list"] as const;

/** The most model ids an allowed-list policy names. */
export const STUDIO_SUBAGENT_MODEL_IDS_MAX = 100;

/** Where the server keeps a run's subagent model (`metadata.studioSubagentModel`): written by the server only. */
export const STUDIO_SUBAGENT_MODEL_METADATA_KEY = "studioSubagentModel";

/** A run's subagent model as the server froze it: the policy, the id the request sent, and the model its subagents run on when known before the run. */
export interface StudioRunSubagentModel {
  /** The request policy object; an id sent without a policy implies `{ mode: "fixed" }`. */
  readonly policy: StudioSubagentModelPolicy;
  /** The request's `subagentModelId`, when it sent one. */
  readonly requested?: string;
  /** The model every subagent of the run runs on; absent when it is only known per agent run (inherit with no single changeable agent). */
  readonly effective?: string;
}

const isModelId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200 && !/\s/.test(value);

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
};

/** The policy a value holds, read from own fields only, or the reason it is not one. */
function readSubagentModelPolicy(value: unknown): StudioSubagentModelPolicy | { readonly problem: string } {
  if (!isPlainRecord(value)) return { problem: "subagentModelPolicy must be a plain object" };
  if (!Object.hasOwn(value, "mode")) return { problem: "subagentModelPolicy needs a mode" };
  const mode = value.mode;
  const keys = Object.keys(value);
  if (mode === "inherit" || mode === "fixed") {
    return keys.length === 1 ? { mode } : { problem: `${mode === "inherit" ? "an" : "a"} ${mode} subagentModelPolicy takes no field but mode` };
  }
  if (mode !== "allowed-list") return { problem: 'subagentModelPolicy.mode must be "inherit", "fixed" or "allowed-list"' };
  if (!Object.hasOwn(value, "modelIds")) return { problem: "an allowed-list subagentModelPolicy needs modelIds" };
  if (keys.length !== 2) return { problem: "an allowed-list subagentModelPolicy takes no field but mode and modelIds" };
  const modelIds = value.modelIds;
  if (!Array.isArray(modelIds)) return { problem: "subagentModelPolicy.modelIds must be an array of model ids" };
  const length = modelIds.length;
  if (length === 0 || length > STUDIO_SUBAGENT_MODEL_IDS_MAX) {
    return { problem: `subagentModelPolicy.modelIds must list 1 to ${STUDIO_SUBAGENT_MODEL_IDS_MAX} model ids` };
  }
  const listed: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const entry: unknown = Object.hasOwn(modelIds, index) ? modelIds[index] : undefined;
    if (!isModelId(entry)) {
      return { problem: `subagentModelPolicy.modelIds[${index}] must be 1 to 200 characters with no whitespace` };
    }
    listed.push(entry);
  }
  return { mode, modelIds: listed };
}

/** The policy a value holds, read from own fields only, or undefined when it is not one. */
function subagentModelPolicyOf(value: unknown): StudioSubagentModelPolicy | undefined {
  const read = readSubagentModelPolicy(value);
  return "problem" in read ? undefined : read;
}

/** A run's `subagentModelPolicy`: absent sends nothing; anything but one of the three policy shapes is refused with `subagent_model_invalid`, naming `subagentModelPolicy` in `details.field`. */
export function parseStudioSubagentModelPolicy(value: unknown): StudioSubagentModelPolicy | undefined {
  if (value === undefined) return undefined;
  const read = readSubagentModelPolicy(value);
  if ("problem" in read) throw new StudioProtocolError("subagent_model_invalid", read.problem, 400, { field: "subagentModelPolicy" });
  return read;
}

/**
 * A run's `subagentModelId`: the same model-id syntax as `model`; absent sends nothing. A malformed id
 * is refused with `subagent_model_invalid`, naming `subagentModelId` in `details.field`.
 */
export function parseStudioSubagentModelId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isModelId(value)) {
    throw new StudioProtocolError("subagent_model_invalid", "subagentModelId must be 1 to 200 characters with no whitespace", 400, { field: "subagentModelId" });
  }
  return value;
}

/**
 * Both fields of a run request together: each is checked on its own, then a fixed policy needs an id and an inherit
 * policy takes none (`subagent_model_invalid` on `subagentModelId`). An id without a policy is a fixed policy.
 * Whether the model may run is the server's check.
 */
export function parseStudioSubagentModelRequest(policyValue: unknown, idValue: unknown): { readonly policy?: StudioSubagentModelPolicy; readonly modelId?: string } {
  const policy = parseStudioSubagentModelPolicy(policyValue);
  const modelId = parseStudioSubagentModelId(idValue);
  if (policy?.mode === "fixed" && modelId === undefined) {
    throw new StudioProtocolError("subagent_model_invalid", "a fixed subagentModelPolicy needs a subagentModelId", 400, { field: "subagentModelId" });
  }
  if (policy?.mode === "inherit" && modelId !== undefined) {
    throw new StudioProtocolError("subagent_model_invalid", "an inherit subagentModelPolicy takes no subagentModelId", 400, { field: "subagentModelId" });
  }
  return { ...(policy === undefined ? {} : { policy }), ...(modelId === undefined ? {} : { modelId }) };
}

/** The subagent model a run's metadata holds (own fields only), or undefined when it holds none or not that shape. */
export function studioSubagentModelOf(metadata: JsonObject | undefined): StudioRunSubagentModel | undefined {
  if (metadata === undefined || metadata === null || !Object.hasOwn(metadata, STUDIO_SUBAGENT_MODEL_METADATA_KEY)) return undefined;
  const value: unknown = metadata[STUDIO_SUBAGENT_MODEL_METADATA_KEY];
  if (!isPlainRecord(value) || !Object.hasOwn(value, "policy")) return undefined;
  const policy = subagentModelPolicyOf(value.policy);
  if (policy === undefined) return undefined;
  const requested = Object.hasOwn(value, "requested") ? value.requested : undefined;
  const effective = Object.hasOwn(value, "effective") ? value.effective : undefined;
  if ((requested !== undefined && !isModelId(requested)) || (effective !== undefined && !isModelId(effective))) return undefined;
  return { policy, ...(requested === undefined ? {} : { requested }), ...(effective === undefined ? {} : { effective }) };
}
