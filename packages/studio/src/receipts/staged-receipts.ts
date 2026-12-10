// The audit receipts keyed writes stage in their run store transactions: one concern. On a run store URL the trail is a local
// file, so a keyed write's receipt cannot commit with the write; it is kept in the run store with the write (StudioWriteKeyStore
// stageReceipt) and appended here once the write has committed. The server that answered the write appends it at once. A
// receipt still staged after STAGED_RECEIPT_GRACE_MS belongs to a server that stopped between its commit and its receipt: any
// server with a trail on disk takes it when a retry with the same key reaches it, when it starts, and at every sweep after.

import type { StudioWriteKeyStore } from "../runs/run-store-records.js";
import type { StudioReceiptLog } from "./receipt-log.js";

/** How long a receipt stays staged before a server other than the one that staged it takes it (that server is presumed stopped). */
export const STAGED_RECEIPT_GRACE_MS = 30_000;
/** How often a running server looks for receipts a stopped server left staged. */
export const STAGED_RECEIPT_SWEEP_MS = 30_000;

/**
 * Appends the receipts the server staged itself (`ids`, from the write it just committed) to the audit trail, then forgets them.
 * A receipt already in the trail (a delivery that stopped before it forgot it) is not appended again.
 */
export async function deliverOwnReceipts(writeKeys: StudioWriteKeyStore, receipts: StudioReceiptLog, ids: readonly string[]): Promise<number> {
  return append(writeKeys, receipts, { ids }, false);
}

/**
 * Appends the receipts a stopped server left staged (those staged more than STAGED_RECEIPT_GRACE_MS ago on the run store's clock,
 * never this server's, so servers whose clocks disagree still wait the same grace; of `ids` when given) to
 * this server's trail. A trail in memory takes none: it would lose them when the process ends, with the staged copy gone.
 */
export async function deliverLeftReceipts(writeKeys: StudioWriteKeyStore, receipts: StudioReceiptLog, ids?: readonly string[]): Promise<number> {
  if (!receipts.durable) return 0;
  return append(writeKeys, receipts, { ...(ids === undefined ? {} : { ids }), olderThanMs: STAGED_RECEIPT_GRACE_MS }, true);
}

/** `fresh`: look for the receipt in the stored rows, not the cache this process keeps (a receipt another process of this trail may have appended). */
function append(writeKeys: StudioWriteKeyStore, receipts: StudioReceiptLog, only: { readonly ids?: readonly string[]; readonly olderThanMs?: number }, fresh: boolean): Promise<number> {
  if (writeKeys.deliverReceipts === undefined) return Promise.resolve(0);
  const present = async (id: string) => fresh ? (await receipts.list()).receipts.some((receipt) => receipt.id === id) : await receipts.get(id) !== undefined;
  return writeKeys.deliverReceipts(async (staged) => { if (!await present(staged.id)) await receipts.append(staged); }, only);
}
