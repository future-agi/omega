import type { ModelRequest } from "./types.js";

// Shared internally, never re-exported from a package entry point or serialized on the wire.
export const DEFAULT_MODEL_OUTPUT_ALLOWANCE = Symbol("omega.default-model-output-allowance");
type DefaultAllowanceRequest = ModelRequest & { readonly [DEFAULT_MODEL_OUTPUT_ALLOWANCE]?: true };

const CHOSEN_OUTPUT_ALLOWANCE = Symbol("omega.chosen-output-allowance");
type ChosenAllowanceRequest = ModelRequest & { readonly [CHOSEN_OUTPUT_ALLOWANCE]?: true };

/** Mark a request whose default allowance is a number the person or the program set for the run. */
export function markChosenOutputAllowance(request: ModelRequest): ModelRequest {
  const marked: ChosenAllowanceRequest = { ...request, [CHOSEN_OUTPUT_ALLOWANCE]: true };
  return marked;
}

/** True when the output limit of this call is a number that somebody chose: no limit, or a default of Omega's, is none. */
export function hasChosenOutputCap(request: ModelRequest): boolean {
  return request.maxOutputTokens !== undefined && (!isDefaultModelOutputAllowance(request)
    || (request as ChosenAllowanceRequest)[CHOSEN_OUTPUT_ALLOWANCE] === true);
}

/** Keep an adapter's tighter cap for internal defaults, without overriding an explicit caller cap. */
export function capDefaultModelOutputAllowance(request: ModelRequest, cap: number | undefined): ModelRequest {
  if (
    (request as DefaultAllowanceRequest)[DEFAULT_MODEL_OUTPUT_ALLOWANCE] !== true
    || cap === undefined
    || request.maxOutputTokens === undefined
    || !(cap < request.maxOutputTokens)
  ) return request;
  const bounded: DefaultAllowanceRequest = { ...request, maxOutputTokens: cap, [DEFAULT_MODEL_OUTPUT_ALLOWANCE]: true };
  return bounded;
}

/** True when Omega set the request's output limit by itself, so an adapter may lower it. */
export function isDefaultModelOutputAllowance(request: ModelRequest): boolean {
  return (request as DefaultAllowanceRequest)[DEFAULT_MODEL_OUTPUT_ALLOWANCE] === true;
}
