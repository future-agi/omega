/**
 * What the store says about a lock that another program does not give back, as a field of the run's `memory.write.failed` event. The
 * store keeps it in the error's `details`, and the event keeps it out of `error`: a surface may show that text, and this names a
 * local file and what a person can do with it.
 */
import { ownField } from "./own-fields.js";

export function heldLeaseField(error: unknown): { readonly heldLease?: string } {
  if (!(error instanceof Error)) return {};
  const details = ownField(error as { details?: unknown }, "details");
  if (details === null || typeof details !== "object") return {};
  const heldLease = ownField(details as { heldLease?: unknown }, "heldLease");
  return typeof heldLease === "string" ? { heldLease } : {};
}
