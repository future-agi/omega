// A receipt's stored form: one concern, pure. A receipt's hash is sha256 over its canonical JSON without the hash,
// and it names the hash of the receipt before it in its segment (`receipt-verify.ts` walks the chain). Receipts are
// stored as core audit-log entries (`SqliteOmegaAuditLogStore`): the receipt rides in the entry's authorization
// metadata, and the authorization's own fields repeat the receipt's id, hash, action, actor and time. The stored
// authorization must be exactly the one Studio writes for the receipt it carries, so an edit to either copy, or to
// any other field of the row, fails that row's own check.

import { createHash } from "node:crypto";
import {
  canonicalJson, OMEGA_OPERATION_AUTHORIZATION_PROTOCOL, type JsonObject, type OmegaAuditLogEntry, type OmegaOperationAuthorization
} from "@omega/core";
import type { StudioReceipt } from "@omega/studio-protocol";

/** Every receipt is stored under this resource prefix and metadata key. */
export const STUDIO_RECEIPT_RESOURCE_PREFIX = "studio.";
const METADATA_KEY = "studioReceipt";

export type StudioReceiptBody = Omit<StudioReceipt, "hash">;

export function studioReceiptHash(body: StudioReceiptBody): string {
  return `sha256:${createHash("sha256").update(canonicalJson(body as unknown as JsonObject)).digest("hex")}`;
}

/** The core authorization record a receipt is stored as: an `allow` by the local actor, carrying the receipt. */
export function receiptAuthorization(receipt: StudioReceipt): OmegaOperationAuthorization {
  return {
    protocol: OMEGA_OPERATION_AUTHORIZATION_PROTOCOL,
    authorizationId: receipt.id,
    fingerprint: receipt.hash,
    at: receipt.at,
    principalId: receipt.actor,
    action: `studio.${receipt.action}`,
    resource: `${STUDIO_RECEIPT_RESOURCE_PREFIX}${receiptResource(receipt)}`,
    ...(receiptResourceId(receipt) === undefined ? {} : { resourceId: receiptResourceId(receipt)! }),
    decision: "allow",
    reasons: [receipt.summary],
    metadata: { [METADATA_KEY]: receipt as unknown as JsonObject }
  };
}

/** The receipt an audit entry carries, or undefined when it holds none (or one that is not an object). */
export function receiptOfEntry(entry: Pick<OmegaAuditLogEntry, "authorization">): StudioReceipt | undefined {
  const value = entry.authorization.metadata?.[METADATA_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as unknown as StudioReceipt;
}

/** One stored row as the verifier reads it: its storage id, and its authorization (or why it could not be read). */
export type StudioReceiptRow =
  | { readonly entryId: string; readonly authorization: OmegaOperationAuthorization }
  | { readonly entryId: string; readonly unreadable: string };

/** The stored authorization is, field for field, the one Studio writes for this receipt (no field changed, added or removed). */
export function envelopeMatches(authorization: OmegaOperationAuthorization, receipt: StudioReceipt): boolean {
  return canonicalJson(authorization as unknown as JsonObject) === canonicalJson(receiptAuthorization(receipt) as unknown as JsonObject);
}

function receiptResource(receipt: StudioReceipt): string {
  if (receipt.interruptId !== null) return "interrupt";
  if (receipt.runId !== null) return "run";
  if (receipt.threadId !== null) return "thread";
  return "server";
}

function receiptResourceId(receipt: StudioReceipt): string | undefined {
  return receipt.interruptId ?? receipt.runId ?? receipt.threadId ?? undefined;
}
