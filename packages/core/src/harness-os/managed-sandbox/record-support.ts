/**
 * @module harness-os/managed-sandbox/record-support
 *
 * Record construction and the small guards every lifecycle verb shares: building a
 * {@link ManagedSandboxRecord} under `exactOptionalPropertyTypes`, carrying identity and
 * lifecycle analytics through a state move (`withState`), ISO-clock checks, and the typed
 * refusals for a closed runtime, a wrong state, or a malformed approved base. Moved out of
 * `./lifecycle.js` unchanged so the state machine and the verbs added beside it
 * (`./freeze.js`, `./adopt.js`, `./workspace-io.js`) share one copy.
 */
import type { ArtifactRef } from "../../harness-os-contracts.js";
import type { SandboxWorkspace } from "../../harness-os-sandbox.js";
import { isIsoTimestamp } from "./state-validation.js";
import {
  ManagedSandboxError,
  OMEGA_MANAGED_SANDBOX_PROTOCOL,
  type ManagedSandboxRecord,
  type ManagedSandboxState,
  type RecoverManagedSandboxOptions
} from "./types.js";

/** Fields required to build a {@link ManagedSandboxRecord} (optionals are explicit-nullable). */
export interface RecordFields {
  readonly tenantId: string | undefined;
  readonly id: string;
  readonly state: ManagedSandboxState;
  readonly providerKind: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly generation: number;
  readonly label: string | undefined;
  readonly snapshotRef: ArtifactRef | undefined;
  readonly workspace: SandboxWorkspace | undefined;
  readonly pendingCleanup: SandboxWorkspace | undefined;
  readonly cleanupError: string | undefined;
  readonly lastActivityAt: string | undefined;
  readonly hibernateCount: number | undefined;
  readonly resumeCount: number | undefined;
  readonly lastHibernatedAt: string | undefined;
  readonly lastResumedAt: string | undefined;
  readonly frozenAt: string | undefined;
  /** Optional so callers that predate the paused state build the same record; absent means not paused. */
  readonly pausedAt?: string | undefined;
}

/** Construct a record, conditionally spreading optionals to satisfy exactOptionalPropertyTypes. */
export function buildRecord(fields: RecordFields): ManagedSandboxRecord {
  return {
    protocol: OMEGA_MANAGED_SANDBOX_PROTOCOL,
    ...(declaredManagedSandboxTenantId(fields, "The managed sandbox record fields") !== undefined ? { tenantId: declaredManagedSandboxTenantId(fields, "The managed sandbox record fields")! } : {}), // rule R
    id: fields.id,
    state: fields.state,
    providerKind: fields.providerKind,
    createdAt: fields.createdAt,
    updatedAt: fields.updatedAt,
    generation: fields.generation,
    ...(fields.label !== undefined ? { label: fields.label } : {}),
    ...(fields.snapshotRef !== undefined ? { snapshotRef: fields.snapshotRef } : {}),
    ...(fields.workspace !== undefined ? { workspace: fields.workspace } : {}),
    ...(fields.pendingCleanup !== undefined ? { pendingCleanup: fields.pendingCleanup } : {}),
    ...(fields.cleanupError !== undefined ? { cleanupError: fields.cleanupError } : {}),
    ...(fields.lastActivityAt !== undefined ? { lastActivityAt: fields.lastActivityAt } : {}),
    ...(fields.hibernateCount !== undefined ? { hibernateCount: fields.hibernateCount } : {}),
    ...(fields.resumeCount !== undefined ? { resumeCount: fields.resumeCount } : {}),
    ...(fields.lastHibernatedAt !== undefined ? { lastHibernatedAt: fields.lastHibernatedAt } : {}),
    ...(fields.lastResumedAt !== undefined ? { lastResumedAt: fields.lastResumedAt } : {}),
    ...(fields.frozenAt !== undefined ? { frozenAt: fields.frozenAt } : {}),
    ...(ownField(fields, "pausedAt") !== undefined ? { pausedAt: ownField(fields, "pausedAt")! } : {})
  };
}

/**
 * Transition a record to a new state, carrying identity/createdAt/lifecycle-analytics and applying
 * the given changes. The analytics fields (activity clock + hibernate/resume counters + timestamps)
 * carry forward from `prev` unless a change overrides them - so a plain state move never loses the
 * accumulated ops history, and a legacy record with none of them stays field-free (its readers
 * default via `managedSandboxActivityAt`).
 *
 * `frozenAt` is different: it is a fact about the CURRENT binding, so it is kept only when the record
 * moves to `frozen` or is fenced to `recovery_required` (where it tells `recover` to land the sandbox
 * back in `frozen`). Every other move drops it, so no active, hibernated or destroyed record claims
 * to be frozen.
 * `pausedAt` follows the same rule for `paused`: kept only on a move to `paused` or a fence to
 * `recovery_required`, dropped on every other move.
 */
export function withState(
  prev: ManagedSandboxRecord,
  state: ManagedSandboxState,
  changes: {
    readonly updatedAt: string;
    readonly providerKind?: string;
    readonly snapshotRef: ArtifactRef | undefined;
    readonly workspace: SandboxWorkspace | undefined;
    readonly pendingCleanup: SandboxWorkspace | undefined;
    readonly cleanupError: string | undefined;
    readonly generation?: number;
    readonly lastActivityAt?: string;
    readonly hibernateCount?: number;
    readonly resumeCount?: number;
    readonly lastHibernatedAt?: string;
    readonly lastResumedAt?: string;
    readonly frozenAt?: string;
    readonly pausedAt?: string;
  }
): ManagedSandboxRecord {
  return buildRecord({
    tenantId: declaredManagedSandboxTenantId(prev, "The managed sandbox record"),
    id: prev.id,
    state,
    providerKind: changes.providerKind ?? prev.providerKind,
    createdAt: prev.createdAt,
    updatedAt: changes.updatedAt,
    generation: changes.generation ?? prev.generation,
    label: prev.label,
    snapshotRef: changes.snapshotRef,
    workspace: changes.workspace,
    pendingCleanup: changes.pendingCleanup,
    cleanupError: changes.cleanupError,
    lastActivityAt: changes.lastActivityAt ?? prev.lastActivityAt,
    hibernateCount: changes.hibernateCount ?? prev.hibernateCount,
    resumeCount: changes.resumeCount ?? prev.resumeCount,
    lastHibernatedAt: changes.lastHibernatedAt ?? prev.lastHibernatedAt,
    lastResumedAt: changes.lastResumedAt ?? prev.lastResumedAt,
    frozenAt: state === "frozen" || state === "recovery_required" ? ownField(changes, "frozenAt") ?? ownField(prev, "frozenAt") : undefined,
    pausedAt: state === "paused" || state === "recovery_required" ? ownField(changes, "pausedAt") ?? ownField(prev, "pausedAt") : undefined
  });
}

export function assertStoreTenant(actual: string | undefined, expected: string, store: string): void {
  if ((actual ?? "local") !== expected) {
    throw new ManagedSandboxError(
      "tenant_mismatch",
      `Managed sandbox ${store} tenant '${actual ?? "local"}' does not match runtime tenant '${expected}'.`
    );
  }
}

export function assertOpen(closed: boolean): void {
  if (closed) {
    throw new ManagedSandboxError("runtime_closed", "Managed sandbox runtime is closed.");
  }
}

export function requireIsoTimestamp(value: string, field: string): string {
  if (!isIsoTimestamp(value)) {
    throw new ManagedSandboxError("invalid_options", `${field} must be a valid ISO timestamp.`);
  }
  return value;
}

export function laterIso(left: string, right: string): string {
  const validLeft = requireIsoTimestamp(left, "stored timestamp");
  const validRight = requireIsoTimestamp(right, "new timestamp");
  return Date.parse(validRight) > Date.parse(validLeft) ? validRight : validLeft;
}

export function notActiveError(record: ManagedSandboxRecord, verb: string): ManagedSandboxError {
  if (record.state === "frozen") {
    return new ManagedSandboxError(
      "frozen",
      `Managed sandbox '${record.id}' is frozen in memory; unfreeze it before you ${verb}.`
    );
  }
  if (record.state === "paused") {
    return new ManagedSandboxError(
      "paused",
      `Managed sandbox '${record.id}' is paused; resume it before you ${verb}.`
    );
  }
  if (record.state === "recovery_required") {
    return new ManagedSandboxError(
      "recovery_required",
      `Managed sandbox '${record.id}' has a stale provider binding after restart; cannot ${verb}.`
    );
  }
  return new ManagedSandboxError(
    "not_active",
    `Managed sandbox '${record.id}' is '${record.state}', not active; cannot ${verb}.`
  );
}

export function optionalApprovedBaseDir(
  options: RecoverManagedSandboxOptions | undefined,
  operation: string
): string | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.approvedBaseDir !== "string" ||
    options.approvedBaseDir.trim().length === 0 ||
    options.approvedBaseDir.includes("\0")
  ) {
    throw new ManagedSandboxError("invalid_options", `${operation}.approvedBaseDir must be a non-empty path.`);
  }
  return options.approvedBaseDir;
}

export function requireMatchingCleanupRecord(
  current: ManagedSandboxRecord | undefined,
  expected: ManagedSandboxRecord,
  workspace: SandboxWorkspace
): ManagedSandboxRecord {
  if (
    current === undefined ||
    current.state !== expected.state ||
    ownField(current, "pendingCleanup")?.id !== workspace.id || // as the record holds it
    current.generation !== expected.generation
  ) {
    throw new ManagedSandboxError(
      "cleanup_failed",
      `Sandbox '${expected.id}' changed while provider cleanup was in flight; cleanup state was retained fail-closed.`
    );
  }
  return current;
}
import { declaredManagedSandboxTenantId } from "./declared-tenant.js";
import { ownField } from "../../own-fields.js"; // tenantId, and withState's frozenAt (PPOLL-SANDBOX-c)
