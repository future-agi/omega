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

// By value: a cap that was set after the ledger's no longer matches, and counts as chosen.
const SHIPPED_OUTPUT_CAP = Symbol("omega.shipped-output-cap");
type ShippedCapRequest = ModelRequest & { readonly [SHIPPED_OUTPUT_CAP]?: number };

/** The mark, as a spread, of a cap that a spend ledger took from a shipped limit, for a second ledger around the same call. */
export function shippedOutputCapMark(cap: number): object {
  return { [SHIPPED_OUTPUT_CAP]: cap };
}

const ASKED_AGAIN_OUTSIDE = Symbol("omega.asked-again-outside");

/** The mark, as a spread, of a call that its spend ledger asks again when the provider refuses it. */
export const askedAgainOutsideMark: object = { [ASKED_AGAIN_OUTSIDE]: true };

/** True when a ledger around this one asks this call again, so that only one of them does. */
export function isAskedAgainOutside(request: ModelRequest): boolean {
  return (request as ModelRequest & { readonly [ASKED_AGAIN_OUTSIDE]?: true })[ASKED_AGAIN_OUTSIDE] === true;
}

/** True when nobody chose how much this call may write: it has no cap, a ledger's own, or only a default of Omega's. */
export function hasNoChosenOutputCap(request: ModelRequest): boolean {
  return request.maxOutputTokens === undefined
    || (request as ShippedCapRequest)[SHIPPED_OUTPUT_CAP] === request.maxOutputTokens
    || ((request as DefaultAllowanceRequest)[DEFAULT_MODEL_OUTPUT_ALLOWANCE] === true
      && (request as ChosenAllowanceRequest)[CHOSEN_OUTPUT_ALLOWANCE] !== true);
}

/** True when the output limit of this call is a number that somebody chose. */
export function hasChosenOutputCap(request: ModelRequest): boolean {
  return !hasNoChosenOutputCap(request);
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

/** True when Omega chose the request's output limit by itself, so a vendor's refusal or adapter cap may lower it. */
export function isOwnOutputAllowance(request: ModelRequest): boolean {
  return (request as DefaultAllowanceRequest)[DEFAULT_MODEL_OUTPUT_ALLOWANCE] === true
    && (request as ChosenAllowanceRequest)[CHOSEN_OUTPUT_ALLOWANCE] !== true;
}
