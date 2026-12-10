// Decode only the persisted bytes here. Never classify an audit read, append, or SQLite error as malformed JSON.
import type { OmegaOperationAuthorization } from "@omega/core";
import { studioModuleSchemas, validateStudioJsonSchema, type StudioReceipt } from "@omega/studio-protocol";
import type { SealedAuditRow } from "./audit-file.js";
import { receiptAuthorization, receiptOfEntry, studioReceiptHash } from "./receipt-chain.js";

const receiptSchema = studioModuleSchemas().StudioReceipt!;
const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);

/** The indexed run and receipt identify the committed deletion. The sealed payload cannot choose either identity. */
export function decodeSealedDeletion(envelope: unknown, answer: unknown, runId: unknown, receiptId: unknown):
  { row: SealedAuditRow; receipt: StudioReceipt } | undefined {
  if (typeof runId !== "string" || !runId || typeof receiptId !== "string" || !receiptId || typeof envelope !== "string" ||
      answer !== JSON.stringify({ deleted: runId })) return undefined;
  try {
    const row: unknown = JSON.parse(envelope);
    if (!record(row) || Object.keys(row).length !== 3 || typeof row.entryId !== "string" || !row.entryId ||
        typeof row.recordedAt !== "string" || typeof row.authorizationJson !== "string") return undefined;
    const auth = JSON.parse(row.authorizationJson) as OmegaOperationAuthorization;
    if (!record(auth) || auth.authorizationId !== receiptId) return undefined;
    const receipt = receiptOfEntry({ authorization: auth });
    if (!receipt || validateStudioJsonSchema(receiptSchema, receipt).length || receipt.id !== receiptId || receipt.runId !== runId ||
        receipt.action !== "write" || receipt.operationId !== "deleteRun" || receipt.interruptId !== null ||
        JSON.stringify(receipt.detail) !== answer || receipt.at !== row.recordedAt || new Date(receipt.at).toISOString() !== receipt.at) return undefined;
    const { hash, ...body } = receipt;
    if (studioReceiptHash(body) !== hash || row.authorizationJson !== JSON.stringify(receiptAuthorization(receipt))) return undefined;
    return { row: { entryId: row.entryId, recordedAt: row.recordedAt, authorizationJson: row.authorizationJson }, receipt };
  } catch { return undefined; }
}
