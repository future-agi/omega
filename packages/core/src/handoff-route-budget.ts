import { restrictingField } from "./declared-field.js";
import { ownField } from "./own-fields.js";
import type { OmegaRuntimeRunOptions, RuntimeModelResponseHandler } from "./runtime.js";
import { OmegaRunLimitExceededError } from "./runtime-middleware.js";
import { OmegaSpendBudgetExceededError, ZERO_SPEND, accrueSpend, priceTokensUsd, type OmegaModelPrice } from "./spend-budget.js";
import type { AgentSpec, HandoffRoutePolicy } from "./types.js";

/**
 * The limits a handoff route puts on the run of its target: the declared `budget` fields, each checked to be a
 * positive finite number (a whole number for the two call counts), and what its `contextLease` lends:
 * `leaseTtlMs` (the lease's `ttlMs`, a lifetime the run may not outlive) and `leaseSharedBlocks` (how many of the
 * target's shared memory blocks the lease lends: `maxRefs` less the trace reference the lease always carries, or
 * 0 when its `permissions` leave out `read`).
 */
export interface HandoffRouteLimits {
  readonly maxDurationMs?: number;
  readonly maxModelCalls?: number;
  readonly maxToolCalls?: number;
  readonly maxCostUsd?: number;
  readonly leaseTtlMs?: number;
  readonly leaseSharedBlocks?: number;
}

type LimitName = keyof HandoffRouteLimits;
type BudgetName = "maxDurationMs" | "maxModelCalls" | "maxToolCalls" | "maxCostUsd";
const LIMITS: ReadonlyArray<readonly [BudgetName, boolean]> = [
  ["maxDurationMs", false],
  ["maxModelCalls", true],
  ["maxToolCalls", true],
  ["maxCostUsd", false]
];
const ALL_LIMITS: readonly LimitName[] = ["maxDurationMs", "maxModelCalls", "maxToolCalls", "maxCostUsd", "leaseTtlMs", "leaseSharedBlocks"];

/**
 * The limits a route policy declares in `budget` and `contextLease`, or `undefined` when it declares none. Fields are
 * read as the policy holds them (a prototype's value is refused, not taken). A budget or lease that is not an object,
 * a budget limit or `ttlMs` that is not a positive number, a `maxRefs` that is not a whole number of 0 or more, or
 * `permissions` that are not a list, throws: a declared limit that cannot be read is never taken as no limit.
 */
export function handoffRouteLimits(policy: HandoffRoutePolicy | undefined): HandoffRouteLimits | undefined {
  if (policy === undefined) return undefined;
  const limits: Partial<Record<LimitName, number>> = {};
  const budget: unknown = restrictingField(policy, "budget", "The handoff route policy");
  if (budget !== undefined) {
    if (budget === null || typeof budget !== "object" || Array.isArray(budget)) {
      throw new TypeError("The handoff route budget must be an object.");
    }
    for (const [name, whole] of LIMITS) {
      const value: unknown = restrictingField(budget, name, "The handoff route budget");
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (whole && !Number.isSafeInteger(value))) {
        throw new RangeError(`The handoff route budget ${name} must be a positive ${whole ? "whole number" : "number"}.`);
      }
      limits[name] = value;
    }
  }
  const lease: unknown = restrictingField(policy, "contextLease", "The handoff route policy");
  if (lease !== undefined) {
    if (lease === null || typeof lease !== "object" || Array.isArray(lease)) {
      throw new TypeError("The handoff route context lease must be an object.");
    }
    const ttlMs: unknown = restrictingField(lease, "ttlMs", "The handoff route context lease");
    if (ttlMs !== undefined) {
      if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError("The handoff route context lease ttlMs must be a positive number.");
      }
      limits.leaseTtlMs = ttlMs;
    }
    const maxRefs: unknown = restrictingField(lease, "maxRefs", "The handoff route context lease");
    if (maxRefs !== undefined) {
      if (typeof maxRefs !== "number" || !Number.isSafeInteger(maxRefs) || maxRefs < 0) {
        throw new RangeError("The handoff route context lease maxRefs must be a whole number of 0 or more.");
      }
      limits.leaseSharedBlocks = Math.max(0, maxRefs - 1); // the lease's first reference is always the trace
    }
    if (!leaseLendsRead(restrictingField(lease, "permissions", "The handoff route context lease"))) limits.leaseSharedBlocks = 0;
  }
  return ALL_LIMITS.some((name) => limits[name] !== undefined) ? limits : undefined;
}

/** Whether a lease's `permissions` lend `read`: an absent or empty list is the default `read` and `cite`. */
function leaseLendsRead(permissions: unknown): boolean {
  if (permissions === undefined) return true;
  if (!Array.isArray(permissions)) throw new TypeError("The handoff route context lease permissions must be a list.");
  const length = restrictingField(permissions, "length", "The handoff route context lease permissions");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
    throw new TypeError("The handoff route context lease permissions must have a readable length.");
  }
  if (length === 0) return true;
  for (let index = 0; index < length; index += 1) {
    if (restrictingField(permissions, index, "The handoff route context lease permissions") === "read") return true;
  }
  return false;
}

/**
 * The target's spec with its shared memory blocks cut to the ones the route's lease lends: the first
 * `leaseSharedBlocks` of its distinct `memory.sharedBlockIds`, in order, which are the blocks the lease records.
 * A spec with no shared blocks, or a route that lends them all, comes back as it is.
 */
export function leasedRunSpec(spec: AgentSpec, limits: HandoffRouteLimits | undefined): AgentSpec {
  const lent = limits?.leaseSharedBlocks;
  if (lent === undefined) return spec;
  const memory = ownField(spec, "memory");
  const ids = memory === undefined ? undefined : ownField(memory, "sharedBlockIds");
  if (memory === undefined || ids === undefined) return spec;
  const distinct = [...new Set(ids)];
  if (distinct.length <= lent) return spec;
  return { ...spec, memory: { ...memory, sharedBlockIds: distinct.slice(0, lent) } };
}

/** The time limit a route puts on its target's run (the lower of `budget.maxDurationMs` and the lease's `ttlMs`), and which field sets it. */
export function routeTimeLimit(limits: HandoffRouteLimits | undefined): { readonly ms: number; readonly field: string } | undefined {
  const duration = limits?.maxDurationMs;
  const ttl = limits?.leaseTtlMs;
  if (ttl !== undefined && (duration === undefined || ttl < duration)) return { ms: ttl, field: "contextLease ttlMs" };
  return duration === undefined ? undefined : { ms: duration, field: "budget maxDurationMs" };
}

/** The tightest of several routes' limits, field by field (a step reached over two routes obeys both). */
export function tightestHandoffRouteLimits(all: ReadonlyArray<HandoffRouteLimits | undefined>): HandoffRouteLimits | undefined {
  const merged: Partial<Record<LimitName, number>> = {};
  for (const limits of all) {
    if (limits === undefined) continue;
    for (const name of ALL_LIMITS) {
      const value = limits[name];
      if (value === undefined) continue;
      const kept = merged[name];
      merged[name] = kept === undefined ? value : Math.min(kept, value);
    }
  }
  return ALL_LIMITS.some((name) => merged[name] !== undefined) ? merged : undefined;
}

/**
 * The run options of a handed-off run with a route's call, tool-call and cost limits applied on top of the
 * caller's: `maxToolCalls` is the lower of the two, and model calls and cost are counted in `onModelResponse`
 * after the caller's own handler. Duration is not here: it needs a signal, see {@link routeDurationSignal}.
 *
 * - Model calls: the run stops with `OmegaRunLimitExceededError` (`OMEGA_MODEL_CALL_LIMIT`) at the response that
 *   would need one more call than the limit, so no call past the limit is sent.
 * - Cost: each response's reported usage is priced (the app's `spendBudget.priceTable`, else the built-in prices)
 *   and added up. The run stops with `OmegaSpendBudgetExceededError` at the response that brings the total to the
 *   limit or past it; a model with no price stops the run at its first response, as a hard spend budget refuses it.
 */
export function applyHandoffRouteLimits<T extends OmegaRuntimeRunOptions>(
  options: T,
  limits: HandoffRouteLimits | undefined,
  priceTable?: Readonly<Record<string, OmegaModelPrice>>
): T {
  if (limits === undefined) return options;
  const applied: Record<string, unknown> = { ...(options as object) };
  const { maxToolCalls, maxModelCalls, maxCostUsd } = limits;
  if (maxToolCalls !== undefined) {
    const caller = ownField(options, "maxToolCalls");
    applied.maxToolCalls = typeof caller === "number" && Number.isSafeInteger(caller) && caller >= 1 ? Math.min(caller, maxToolCalls)
      : caller === undefined ? maxToolCalls : caller;
  }
  if (maxModelCalls !== undefined || maxCostUsd !== undefined) {
    const caller: RuntimeModelResponseHandler | undefined = ownField(options, "onModelResponse");
    let responses = 0;
    let spent = ZERO_SPEND;
    applied.onModelResponse = (async (response, context) => {
      if (caller !== undefined) await caller(response, context);
      responses += 1;
      if (maxCostUsd !== undefined) {
        if (priceTokensUsd(0, 0, context.model, priceTable) === undefined) {
          throw new OmegaSpendBudgetExceededError({
            status: "block", dimension: "capability",
            reason: `The handoff route budget maxCostUsd cannot be checked: model ${context.model} has no known price.`
          });
        }
        spent = accrueSpend(spent, ownField(response, "usage"), context.model, priceTable);
        if (spent.usd >= maxCostUsd) {
          throw new OmegaSpendBudgetExceededError({
            status: "block", dimension: "usd", limit: maxCostUsd, projected: spent.usd,
            reason: `The handoff route budget maxCostUsd of ${maxCostUsd} was reached (${spent.usd} spent).`
          });
        }
      }
      const calls = ownField(response, "toolCalls");
      if (maxModelCalls !== undefined && responses >= maxModelCalls && Array.isArray(calls) && calls.length > 0) {
        throw new OmegaRunLimitExceededError({ code: "OMEGA_MODEL_CALL_LIMIT", limit: maxModelCalls, attempted: responses + 1, turn: context.turn });
      }
    }) satisfies RuntimeModelResponseHandler;
  }
  return applied as T;
}

/**
 * A signal that aborts after the route's time limit, the lower of `budget.maxDurationMs` and the lease's `ttlMs` (or
 * when `signal` aborts), and the call that releases its timer. With no time limit the signal is returned as it is.
 */
export function routeDurationSignal(
  signal: AbortSignal | undefined,
  limits: HandoffRouteLimits | undefined
): { readonly signal: AbortSignal | undefined; readonly dispose: () => void } {
  const limit = routeTimeLimit(limits);
  if (limit === undefined) return { signal, dispose: () => undefined };
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(signal!.reason);
  if (signal?.aborted === true) controller.abort(signal.reason);
  else signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`Handoff route limit exceeded: ${limit.field} ${limit.ms} ms.`)), limit.ms);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  };
}
