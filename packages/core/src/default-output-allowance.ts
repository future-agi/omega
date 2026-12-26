import type { ModelRequest } from "./types.js";

// Shared internally, never re-exported from a package entry point or serialized on the wire.
export const DEFAULT_MODEL_OUTPUT_ALLOWANCE = Symbol("omega.default-model-output-allowance");
type DefaultAllowanceRequest = ModelRequest & { readonly [DEFAULT_MODEL_OUTPUT_ALLOWANCE]?: true };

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

// The runtime hands a caller's `modelSettings.maxOutputTokens` on as a default allowance too, so that a spend
// budget or an adapter's configured cap can lower it. This second mark says that a caller chose the number.
const CALLER_OUTPUT_LIMIT = Symbol("omega.caller-output-limit");
type CallerLimitRequest = ModelRequest & { readonly [CALLER_OUTPUT_LIMIT]?: true };
const callerLimitControllers = new WeakSet<object>();

/** Record that a pacing controller's output limit was given by the caller (`--max-output-tokens`, for one). */
export function noteCallerOutputLimit(controller: object): void {
  callerLimitControllers.add(controller);
}

/** Mark a request whose output limit the caller chose, on `modelSettings` or on the pacing controller. */
export function markCallerOutputLimit(request: ModelRequest, modelSetting: number | undefined, controller: object | undefined): ModelRequest {
  if (modelSetting === undefined && (controller === undefined || !callerLimitControllers.has(controller))) return request;
  const marked: CallerLimitRequest = { ...request, [CALLER_OUTPUT_LIMIT]: true };
  return marked;
}

/** True when Omega chose the request's output limit by itself, so a vendor's refusal may lower it. */
export function isOwnOutputAllowance(request: ModelRequest): boolean {
  return (request as DefaultAllowanceRequest)[DEFAULT_MODEL_OUTPUT_ALLOWANCE] === true
    && (request as CallerLimitRequest)[CALLER_OUTPUT_LIMIT] !== true;
}
