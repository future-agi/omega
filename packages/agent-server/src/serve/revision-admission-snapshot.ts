import { revisionRuntimeKey, StudioDevStore, type LedgerEntry, type ManagedStoreEvidence, type StudioStoreExclusion } from "@omega/studio";
import type { RevisionActivationReceipt, RevisionControlRuntime } from "./revision-control.js";

/** One captured immutable election request: exact target, operation, expected G and owner (null: absent floor admission). */
export interface CapturedElection {
  readonly operationId: string;
  readonly runtime: RevisionControlRuntime;
  readonly expectedAdmissionGeneration: number;
  readonly expectedOwner: RevisionControlRuntime | null;
  readonly ticket?: string;
}
export type ElectionDisposition =
  | { readonly kind: "COMMITTED"; readonly receipt: RevisionActivationReceipt; readonly serving: boolean }
  | { readonly kind: "SETTLED_NO_COMMIT"; readonly generation: number; readonly owner: string | null }
  | { readonly kind: "UNKNOWN"; readonly reason: string };

/** Read-only exact-V observation; any unreadable, unsupported or inconsistent store is UNKNOWN, never empty. */
export async function observeRevisionAdmission(location: string, deploymentId: string, mode: "live" | "closed",
  exclusion?: StudioStoreExclusion): Promise<ManagedStoreEvidence | { readonly kind: "UNKNOWN"; readonly reason: string }> {
  try { return await StudioDevStore.prepareExistingManaged({ location, deploymentId, mode, ...(exclusion === undefined ? {} : { exclusion }) }); }
  catch { return Object.freeze({ kind: "UNKNOWN", reason: "unreadable store" }); }
}

function receiptOf(entry: LedgerEntry): RevisionActivationReceipt {
  return Object.freeze({ protocol: 1, phase: "active", operationId: entry.operationId!, committedAdmissionGeneration: entry.generation,
    runtime: JSON.parse(entry.owner) as RevisionControlRuntime });
}
function key(runtime: RevisionControlRuntime | null): string | null {
  return runtime === null ? null : revisionRuntimeKey(runtime);
}

/**
 * Classify one captured request against a coherent exact-V snapshot. A commit is irrevocable and may be read live; no-commit
 * needs a writer-excluded closed snapshot of complete ledger history with the actual owner/G unchanged at the request's fence.
 * Legacy observed admission is never a receipt. A dead owner's committed receipt is checkpoint evidence, not serving permission.
 */
export function classifyElection(evidence: ManagedStoreEvidence | { readonly kind: "UNKNOWN" }, request: CapturedElection,
  volume: { readonly dev: number; readonly ino: number }): ElectionDisposition {
  const unknown = (reason: string) => Object.freeze({ kind: "UNKNOWN" as const, reason });
  if (!Object.hasOwn(evidence, "mode")) return unknown("unreadable store");
  const store = evidence as ManagedStoreEvidence;
  if (store.volume.dev !== volume.dev || store.volume.ino !== volume.ino) return unknown("wrong volume");
  if (store.ownership !== "ledger") return unknown("no admission ledger");
  const target = key(request.runtime), expected = key(request.expectedOwner), ticket = request.ticket ?? null;
  const entry = store.ledger.find((row) => row.operationId === request.operationId);
  if (entry !== undefined) {
    if (entry.owner !== target || entry.expectedOwner !== expected || entry.generation !== request.expectedAdmissionGeneration + 1 ||
        entry.ticket !== ticket) return unknown("conflicting ledger entry");
    return Object.freeze({ kind: "COMMITTED", receipt: receiptOf(entry), serving: store.mode === "live" && store.liveLease &&
      store.admission?.owner === entry.owner && store.admission.generation === entry.generation });
  }
  if (store.mode !== "closed") return unknown("writers not excluded");
  const absentFloor = expected === null && store.admission === null && store.floor !== null &&
    store.floor.floor === request.expectedAdmissionGeneration && store.floor.ticket === ticket;
  const unchanged = expected !== null && ticket === null && store.admission?.owner === expected && store.admission.generation === request.expectedAdmissionGeneration;
  return absentFloor || unchanged ? Object.freeze({ kind: "SETTLED_NO_COMMIT", generation: request.expectedAdmissionGeneration, owner: expected })
    : unknown("unexplained admission");
}

/** A volume with no managed marker, ticket, admission, ledger or observed owner; ordinary rows may exist. Needs a writer-excluded snapshot. */
export function presentUninitialized(evidence: ManagedStoreEvidence | { readonly kind: "UNKNOWN" }): boolean {
  if (!Object.hasOwn(evidence, "mode")) return false;
  const store = evidence as ManagedStoreEvidence;
  return store.mode === "closed" && store.ownership !== "legacy" && store.admission === null && store.observed === null &&
    store.floor === null && store.ledger.length === 0;
}

/**
 * Fold a resource-validated chain from the exact stored request (lost acknowledgement) or an accepted receipt. Every edge
 * names its exact predecessor owner/G, advances by one and, past the anchor, keeps the same launch binding; the tail must be
 * the current admission. Missing links, jumps and equal-generation conflicting owners are refused.
 */
export function foldReceiptChain(anchor: { readonly request: CapturedElection } | { readonly receipt: RevisionActivationReceipt },
  edges: readonly LedgerEntry[], admission: { readonly generation: number; readonly owner: string } | null): RevisionActivationReceipt {
  const ordered: LedgerEntry[] = [];
  for (const edge of [...edges].sort((left, right) => left.generation - right.generation)) {
    const last = ordered.at(-1);
    if (last?.generation !== edge.generation) ordered.push(edge);
    else if (JSON.stringify(last) !== JSON.stringify(edge)) throw new Error("Conflicting owners at one admission generation");
  }
  const fromRequest = Object.hasOwn(anchor, "request");
  const request = fromRequest ? (anchor as { request: CapturedElection }).request : undefined;
  const receipt = fromRequest ? undefined : (anchor as { receipt: RevisionActivationReceipt }).receipt;
  const generation = request !== undefined ? request.expectedAdmissionGeneration + 1 : receipt!.committedAdmissionGeneration;
  const start = ordered.findIndex((edge) => edge.generation === generation), first = ordered[start];
  if (first === undefined || first.operationId !== (request ?? receipt)!.operationId || first.owner !== key((request ?? receipt)!.runtime) ||
      (request !== undefined && (first.expectedOwner !== key(request.expectedOwner) || first.ticket !== (request.ticket ?? null)))) {
    throw new Error("Receipt chain does not start at the exact anchor");
  }
  let previous = first;
  for (const edge of ordered.slice(start + 1)) {
    // A restart edge stays on the same deployment/revision and the same non-null launch/container binding.
    const [before, after] = [previous.owner, edge.owner].map((owner) => JSON.parse(owner) as RevisionControlRuntime);
    if (edge.generation !== previous.generation + 1 || edge.expectedOwner !== previous.owner || edge.binding === null || edge.binding !== previous.binding ||
        edge.operationId === null || before!.deploymentId !== after!.deploymentId || before!.revision !== after!.revision) {
      throw new Error("Broken receipt chain");
    }
    previous = edge;
  }
  const tail = previous;
  if (admission === null || admission.generation !== tail.generation || admission.owner !== tail.owner) throw new Error("Receipt chain tail is not current admission");
  return receiptOf(tail);
}
