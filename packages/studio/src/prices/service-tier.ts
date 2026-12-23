// The service tier that served a recorded call: one concern, pure. OpenAI bills its priority tier, and Anthropic its fast
// mode, above the model's standard price. The worker, where the answer is, marks the call with the tier (the one the vendor
// says served it, else the one the request asked for); the server takes the mark off as it prices the call
// (priced-event.ts), so nothing after it sees the mark and every recorded call keeps the protocol's shape.

import { modelResponseServiceTier } from "@omega/core";
import type { StudioModelCall } from "@omega/studio-protocol";

/** The mark a call the worker recorded carries until the server prices it (never stored, streamed or shown). */
const SERVED_TIER = "studioServedTier";

/** The call, marked with the tier that served it; as it came when neither the answer nor the request names one. */
export function markedServedTier(
  call: StudioModelCall,
  response: { readonly raw?: unknown; readonly metadata?: unknown },
): StudioModelCall {
  const tier = modelResponseServiceTier(response) ?? call.appliedDefaults?.serviceTier;
  return tier === undefined ? call : ({ ...call, [SERVED_TIER]: tier } as StudioModelCall);
}

/** The call without its mark, and the tier the mark named. */
export function takeServedTier(call: StudioModelCall): {
  readonly call: StudioModelCall;
  readonly serviceTier?: string;
} {
  if (!Object.hasOwn(call, SERVED_TIER)) return { call };
  const { [SERVED_TIER]: tier, ...rest } = call as StudioModelCall & {
    readonly [SERVED_TIER]?: unknown;
  };
  return {
    call: rest as StudioModelCall,
    ...(typeof tier === "string" ? { serviceTier: tier } : {}),
  };
}
