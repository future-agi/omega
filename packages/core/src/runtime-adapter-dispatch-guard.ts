import type { OmegaRuntimeAdapterLifecycleStatus } from "./runtime-adapters.js";
import type { JsonObject } from "./types.js";

/**
 * Lifecycle admission for runtime adapter dispatch.
 *
 * Retirement is a governance act that must also be a DISPATCH BOUNDARY. A
 * registry that records `retired` while the invoke path still reaches the
 * endpoint gives an operator a retirement that retires nothing: traffic keeps
 * flowing and every attempt writes another invocation record.
 *
 * The check is deliberately registry-level, not transport-level: the bridge
 * dispatcher only sees a manifest, so only a caller holding the registry can
 * know the adapter's lifecycle. Every registry-aware caller must run this before
 * dispatching and must NOT write an invocation record when it refuses — a refusal
 * is not an attempt.
 */
export type RuntimeAdapterDispatchRefusalCode = "adapter_retired" | "adapter_rejected";

/** Lifecycle states that refuse dispatch. */
const REFUSING_LIFECYCLE_STATUSES: Readonly<Record<string, RuntimeAdapterDispatchRefusalCode>> = {
  retired: "adapter_retired",
  rejected: "adapter_rejected"
};

export class RuntimeAdapterDispatchRefusedError extends Error {
  readonly code: RuntimeAdapterDispatchRefusalCode;
  readonly adapterId: string;
  readonly lifecycleStatus: OmegaRuntimeAdapterLifecycleStatus;
  readonly lifecycleRecordId?: string;

  constructor(input: {
    readonly code: RuntimeAdapterDispatchRefusalCode;
    readonly message: string;
    readonly adapterId: string;
    readonly lifecycleStatus: OmegaRuntimeAdapterLifecycleStatus;
    readonly lifecycleRecordId?: string;
  }) {
    super(input.message);
    this.name = "RuntimeAdapterDispatchRefusedError";
    this.code = input.code;
    this.adapterId = input.adapterId;
    this.lifecycleStatus = input.lifecycleStatus;
    if (input.lifecycleRecordId !== undefined) {
      this.lifecycleRecordId = input.lifecycleRecordId;
    }
  }

  /** The machine-readable receipt that explains the refusal. */
  toReceipt(): JsonObject {
    return {
      refused: true,
      code: this.code,
      adapterId: this.adapterId,
      lifecycleStatus: this.lifecycleStatus,
      ...(this.lifecycleRecordId !== undefined ? { lifecycleRecordId: this.lifecycleRecordId } : {}),
      reason: this.message
    };
  }
}

export function isRuntimeAdapterDispatchRefusedError(value: unknown): value is RuntimeAdapterDispatchRefusedError {
  return value instanceof RuntimeAdapterDispatchRefusedError;
}

export interface RuntimeAdapterDispatchLifecycleInput {
  readonly adapterId: string;
  /** Latest lifecycle record for the adapter, or undefined when none was ever recorded. */
  readonly lifecycle?: {
    readonly id?: string;
    readonly status: OmegaRuntimeAdapterLifecycleStatus;
    readonly reason?: string;
    readonly reviewedAt?: string;
  };
}

export interface RuntimeAdapterDispatchAdmission {
  readonly allowed: boolean;
  readonly code?: RuntimeAdapterDispatchRefusalCode;
  readonly reason?: string;
  readonly lifecycleStatus?: OmegaRuntimeAdapterLifecycleStatus;
  readonly lifecycleRecordId?: string;
}

/**
 * Pure admission decision. An adapter with no lifecycle record has never been
 * governed and is allowed: that is the pre-existing contract, and the readiness
 * gate is what covers it.
 */
export function evaluateRuntimeAdapterDispatchAdmission(
  input: RuntimeAdapterDispatchLifecycleInput
): RuntimeAdapterDispatchAdmission {
  const lifecycle = input.lifecycle;
  if (lifecycle === undefined) {
    return { allowed: true };
  }
  const code = REFUSING_LIFECYCLE_STATUSES[lifecycle.status];
  if (code === undefined) {
    return { allowed: true, lifecycleStatus: lifecycle.status, ...(lifecycle.id !== undefined ? { lifecycleRecordId: lifecycle.id } : {}) };
  }
  const detail = lifecycle.reason !== undefined && lifecycle.reason.trim().length > 0 ? ` Reason: ${lifecycle.reason}` : "";
  return {
    allowed: false,
    code,
    lifecycleStatus: lifecycle.status,
    ...(lifecycle.id !== undefined ? { lifecycleRecordId: lifecycle.id } : {}),
    reason: `Runtime adapter ${input.adapterId} is ${lifecycle.status}; dispatch is refused and no invocation was recorded.${detail}`
  };
}

/** Throws a typed refusal when the adapter's lifecycle forbids dispatch. */
export function assertRuntimeAdapterDispatchAllowed(input: RuntimeAdapterDispatchLifecycleInput): void {
  const admission = evaluateRuntimeAdapterDispatchAdmission(input);
  if (admission.allowed) {
    return;
  }
  throw new RuntimeAdapterDispatchRefusedError({
    code: admission.code!,
    message: admission.reason!,
    adapterId: input.adapterId,
    lifecycleStatus: admission.lifecycleStatus!,
    ...(admission.lifecycleRecordId !== undefined ? { lifecycleRecordId: admission.lifecycleRecordId } : {})
  });
}
