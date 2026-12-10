import type { JsonObject } from "./types.js";

/**
 * Single-active-version invariant for versioned policy records.
 *
 * Every Omega policy store that keeps successive reviewed versions of the same
 * logical policy (model route policies, context repair policies, ...) shares one
 * rule: a policy id may have at most ONE record in the active status. Promoting a
 * replacement version must transition the previous active version in the same
 * write, otherwise the runtime has two simultaneously promoted policies and no
 * way to say which one is in force.
 *
 * The transitioned record keeps its evidence and stays a valid rollback target;
 * it is marked `superseded`, not `retired`, because `retired` means "withdrawn"
 * and blocks rollback rehearsals.
 */
export const SUPERSEDED_POLICY_STATUS = "superseded" as const;
export const DEFAULT_ACTIVE_POLICY_STATUS = "promoted" as const;

export interface VersionedPolicyRecordLike {
  readonly id: string;
  readonly policyId: string;
  readonly version: number;
  readonly status: string;
  readonly updatedAt: string;
  readonly metadata?: JsonObject;
}

export interface PolicySupersessionInput<T extends VersionedPolicyRecordLike> {
  /** The record being written. */
  readonly record: T;
  /** Every record currently in the store (any policy id). */
  readonly existing: readonly T[];
  /**
   * False when the write is a no-op duplicate returned by a record creator.
   * A duplicate must not transition anything: repeating a promotion is idempotent.
   */
  readonly created?: boolean;
  /** Status that may only be held by one record per scope. Defaults to `promoted`. */
  readonly activeStatus?: string;
  /**
   * Scope equality. Defaults to same `policyId`. Stores that key a policy by more
   * than its id (a route policy is scoped by policy id AND router id) pass their own.
   */
  readonly sameScope?: (candidate: T, record: T) => boolean;
  /** Status written onto the transitioned records. Defaults to `superseded`. */
  readonly supersededStatus?: string;
}

export interface PolicySupersessionPlan<T extends VersionedPolicyRecordLike> {
  /** The record to write, unchanged. */
  readonly record: T;
  /** Previously active records, already transitioned, to write in the SAME commit. */
  readonly superseded: readonly T[];
}

/**
 * Records that currently hold the active status in the same scope and are not the
 * record being written. Pure: it decides nothing about how they are persisted.
 */
export function selectPolicyVersionsToSupersede<T extends VersionedPolicyRecordLike>(
  input: PolicySupersessionInput<T>
): T[] {
  const activeStatus = input.activeStatus ?? DEFAULT_ACTIVE_POLICY_STATUS;
  if (input.record.status !== activeStatus) {
    return [];
  }
  if (input.created === false) {
    return [];
  }
  const sameScope = input.sameScope ?? defaultPolicyScope;
  return input.existing.filter((candidate) =>
    candidate.id !== input.record.id &&
    candidate.status === activeStatus &&
    sameScope(candidate, input.record));
}

/**
 * Marks one record superseded by another. `at` is the replacement's own
 * `updatedAt` so both rows carry the same instant: a later timestamp on the old
 * row would make it sort as the newest version and mint a duplicate version number.
 */
export function supersedePolicyRecord<T extends VersionedPolicyRecordLike>(
  record: T,
  options: { readonly supersededBy: string; readonly at: string; readonly status?: string }
): T {
  return {
    ...record,
    status: options.status ?? SUPERSEDED_POLICY_STATUS,
    updatedAt: options.at,
    metadata: {
      ...(record.metadata ?? {}),
      supersededBy: options.supersededBy,
      supersededAt: options.at
    }
  };
}

/**
 * The full write set for one policy write: the record plus every previously
 * active record, transitioned. Callers MUST persist all of them together.
 */
export function planPolicyPromotion<T extends VersionedPolicyRecordLike>(
  input: PolicySupersessionInput<T>
): PolicySupersessionPlan<T> {
  const superseded = selectPolicyVersionsToSupersede(input).map((record) =>
    supersedePolicyRecord(record, {
      supersededBy: input.record.id,
      at: input.record.updatedAt,
      ...(input.supersededStatus !== undefined ? { status: input.supersededStatus } : {})
    }));
  return { record: input.record, superseded };
}

/**
 * The predecessor of a new version: the highest existing version in scope, ties
 * broken by the most recent `updatedAt`. Version numbers must come from the
 * highest version rather than the most recently touched record, or superseding a
 * predecessor could hand the next write a version number that is already taken.
 */
export function previousPolicyVersion<T extends VersionedPolicyRecordLike>(
  existing: readonly T[],
  scope: { readonly policyId: string; readonly sameScope?: (candidate: T) => boolean }
): T | undefined {
  const inScope = existing.filter((candidate) =>
    scope.sameScope !== undefined ? scope.sameScope(candidate) : candidate.policyId === scope.policyId);
  return [...inScope].sort((left, right) =>
    right.version - left.version ||
    right.updatedAt.localeCompare(left.updatedAt) ||
    left.id.localeCompare(right.id))[0];
}

/** True when a policy record holds or once held the active status. */
export function isSupersededPolicyStatus(status: string): boolean {
  return status === SUPERSEDED_POLICY_STATUS;
}

function defaultPolicyScope<T extends VersionedPolicyRecordLike>(candidate: T, record: T): boolean {
  return candidate.policyId === record.policyId;
}
