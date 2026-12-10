import type { ActionFollowThroughPolicy } from "@omega/core";

type Policy = ActionFollowThroughPolicy | false;

/** Validate once, before building a handle, and keep a snapshot for its subsequent runs. */
export function readActionFollowThrough(options: { readonly actionFollowThrough?: Policy }): Policy | undefined {
  const policy = Object.hasOwn(options, "actionFollowThrough") ? options.actionFollowThrough : undefined;
  if (policy === undefined || policy === false) return policy;
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) {
    throw new TypeError("actionFollowThrough must be an object or false.");
  }
  const count = Object.hasOwn(policy, "maxContinuations") ? policy.maxContinuations : undefined;
  if (count === undefined) return { maxContinuations: 1 };
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError("actionFollowThrough.maxContinuations must be a nonnegative safe integer");
  }
  return { maxContinuations: count };
}
