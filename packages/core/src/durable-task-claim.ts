import { randomUUID } from "node:crypto";
import { nowIso } from "./id.js";
import { ownField } from "./own-fields.js";
import type {
  OmegaDurableTaskJournalRecord,
  OmegaDurableTaskJournalStore,
  OmegaDurableTaskStepKind
} from "./durable-task-journal-store.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * How long a driver's claim on a started activity or `memory_write` step holds before another driver may
 * take the step over (10 minutes). Set `claimLeaseMs` above the longest step.
 */
export const OMEGA_DURABLE_TASK_DEFAULT_CLAIM_LEASE_MS = 600_000;

/** The claim a driver writes on a `started` record: who runs the step, since when, and for how long. */
export interface OmegaDurableTaskStepClaim {
  readonly id: string;
  /** Wall-clock time (ISO-8601) the claim was made. */
  readonly at: string;
  readonly leaseMs: number;
  /** The id of the expired claim (or the unclaimed started record's absence of one) this claim replaces. */
  readonly takesOver?: string;
}

/** Read the claim on a record's metadata. Own fields only; a malformed claim reads as absent. */
export function omegaDurableTaskStepClaimOf(metadata: JsonObject | undefined): OmegaDurableTaskStepClaim | undefined {
  if (metadata === undefined) return undefined;
  const raw = ownField(metadata, "claim");
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const id = ownField(raw, "id");
  const at = ownField(raw, "at");
  const leaseMs = ownField(raw, "leaseMs");
  const takesOver = ownField(raw, "takesOver");
  if (typeof id !== "string" || id === "" || typeof at !== "string" || typeof leaseMs !== "number") return undefined;
  return {
    id,
    at,
    leaseMs,
    ...(typeof takesOver === "string" ? { takesOver } : {})
  };
}

export type OmegaDurableTaskStepClaimResult =
  | { readonly claimed: true; readonly claimId: string }
  | { readonly claimed: false; readonly error: string };

export interface ClaimOmegaDurableTaskStepInput {
  readonly journal: OmegaDurableTaskJournalStore;
  /** The record read for this key before the claim (`undefined`, or a `started` or `failed` record). */
  readonly existing: OmegaDurableTaskJournalRecord | undefined;
  readonly taskId: string;
  readonly epochId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly stepKind: OmegaDurableTaskStepKind;
  readonly input?: JsonValue;
  readonly metadata: JsonObject;
  /** The timestamp stamped on the saved record. */
  readonly at: string;
  readonly leaseMs?: number;
  /**
   * Take a live claim over instead of being refused: the caller knows the driver that holds it is gone (a recovery
   * plan's `unsafeStartedStepIds`, reviewed). The new claim still names the one it replaces, so of two drivers that
   * take the same claim over, one saves and the other is refused.
   */
  readonly takeOver?: boolean;
}

function claimRefusal(stepId: string, claim: OmegaDurableTaskStepClaim): OmegaDurableTaskStepClaimResult {
  const endsAt = Date.parse(claim.at) + claim.leaseMs;
  const until = Number.isFinite(endsAt) ? ` until ${new Date(endsAt).toISOString()}` : "";
  return {
    claimed: false,
    error: `Step ${stepId} is claimed by another driver${until}; it was not executed. Retry after the claim lease ends, or reconcile the started record.`
  };
}

/**
 * Take the exclusive right to run one side-effecting step. Writes a `started` record that carries a fresh claim.
 * The journal stores save under their own lock or transaction, and a `started` record is replaced by another
 * `started` record only when the new claim names the current claim it takes over, so of two drivers that race for
 * the same key one saves and the other is refused. A live claim (inside its lease) refuses a second driver unless it
 * passes `takeOver`; an expired claim, or a started record with no claim (written before claims), can be taken over.
 */
export async function claimOmegaDurableTaskStep(
  input: ClaimOmegaDurableTaskStepInput
): Promise<OmegaDurableTaskStepClaimResult> {
  const leaseMs = input.leaseMs !== undefined && Number.isFinite(input.leaseMs) && input.leaseMs > 0
    ? input.leaseMs
    : OMEGA_DURABLE_TASK_DEFAULT_CLAIM_LEASE_MS;
  const current = input.existing?.status === "started" ? omegaDurableTaskStepClaimOf(input.existing.metadata) : undefined;
  if (current !== undefined && input.takeOver !== true && Date.now() - Date.parse(current.at) < current.leaseMs) {
    return claimRefusal(input.stepId, current);
  }
  const claim: OmegaDurableTaskStepClaim = {
    id: randomUUID(),
    at: nowIso(),
    leaseMs,
    ...(current !== undefined ? { takesOver: current.id } : {})
  };
  try {
    await input.journal.save({
      taskId: input.taskId,
      epochId: input.epochId,
      stepId: input.stepId,
      idempotencyKey: input.idempotencyKey,
      stepKind: input.stepKind,
      status: "started",
      ...(input.input !== undefined ? { input: input.input } : {}),
      metadata: { ...input.metadata, claim: { ...claim } },
      createdAt: input.at,
      updatedAt: input.at
    });
  } catch (error) {
    const winner = await input.journal.get(input.idempotencyKey);
    const held = winner?.status === "started" ? omegaDurableTaskStepClaimOf(winner.metadata) : undefined;
    // Refuse only to a live claim another driver just saved; any other failure (an identity conflict, a failed record) is the caller's.
    if (held !== undefined && held.id !== claim.id && Date.now() - Date.parse(held.at) < held.leaseMs) {
      return claimRefusal(input.stepId, held);
    }
    throw error;
  }
  return { claimed: true, claimId: claim.id };
}
