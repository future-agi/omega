// What the run record marks and says about a chain check: one concern, pure. The chain is unkeyed: it detects an
// edit, it cannot attribute one. So only a receipt whose own record fails its check is marked broken: verify names
// it (scope `receipt`) by its id and the hash its stored row carries (null when the row carries none), and the
// listed receipt, read from the same stored rows, carries both. A chain-level break (between #k and #k+1: either
// side edited, or rows removed, duplicated, reordered or unreadable, or a head that disagrees) names no receipt and
// marks none; the drawer says it once. While the chain does not verify, no receipt is shown as checked, on either
// side of any break: a row's own segment field could be forged, so it cannot say which rows a break leaves standing.

import type { StudioReceipt, StudioReceiptBreak, StudioReceiptVerification } from "@omega/studio-protocol/client";

/** How the run record shows one entry (a receipt): its own record fails, the whole chain checks, or the chain does not verify. */
export type StudioReceiptCheck = "broken" | "checked" | "unchecked";

const hashOf = (receipt: Pick<StudioReceipt, "hash">): string | null => (typeof receipt.hash === "string" ? receipt.hash : null);

export function isBrokenReceipt(check: StudioReceiptVerification, receipt: Pick<StudioReceipt, "id" | "hash">): boolean {
  return (check.breaks ?? []).some((item) => item.scope === "receipt" && item.receiptId === receipt.id && item.receiptHash === hashOf(receipt));
}

export function receiptCheck(check: StudioReceiptVerification, receipt: Pick<StudioReceipt, "id" | "hash">): StudioReceiptCheck {
  if (isBrokenReceipt(check, receipt)) return "broken";
  return check.ok ? "checked" : "unchecked";
}

/** The chain-level breaks (at most one per segment), then the receipts whose own record fails. */
export function breaksByScope(check: StudioReceiptVerification): { readonly chain: StudioReceiptBreak[]; readonly receipts: StudioReceiptBreak[] } {
  const breaks = check.breaks ?? [];
  return { chain: breaks.filter((item) => item.scope === "chain"), receipts: breaks.filter((item) => item.scope === "receipt") };
}

/** The line under the first entry of a later segment: where the chain broke, never which entry changed. */
export function segmentStartText(segment: number, afterSeq: unknown): string {
  const where = typeof afterSeq !== "number" ? "" : afterSeq === 0 ? " at its start" : ` between #${afterSeq} and #${afterSeq + 1}`;
  return `Starts segment ${segment}: written after the chain broke${where}.`;
}

/**
 * What the run record says about one break, in its own words (STUDIO-10X §4: the receipt chain is the run record, and
 * a receipt one of its entries), built from what the check found and never from the server's message, which uses the
 * API's words. A chain-level break says where the link fails and never which side changed (an unkeyed chain cannot
 * tell); one the stored head shows may also be an edit of the head. An entry whose own record fails says which.
 */
export function breakWords(item: Pick<StudioReceiptBreak, "scope" | "seq" | "afterSeq" | "reason">): string {
  if (item.scope === "receipt") {
    return item.reason === "hash_mismatch" ? `Entry ${item.seq} was changed after it was written`
      : `Entry ${item.seq}'s stored record no longer matches the entry it carries`;
  }
  const where = item.afterSeq === 0 ? "The run record breaks at its start: #1 was edited, or entries were removed or reordered"
    : `The run record breaks between #${item.afterSeq} and #${item.afterSeq + 1}: one of these was edited, or entries were removed or reordered`;
  return item.reason === "head_mismatch" ? `${where}, or the record's stored head was edited` : where;
}
