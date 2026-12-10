// The chain check: one concern, pure. It walks every stored row in storage order, then compares the end of the
// chain with the stored head (how many rows the file held and the newest hash, written with each append). The chain
// is an UNKEYED local sha256 chain in a file the local user can write, so it gives tamper DETECTION, not ATTRIBUTION:
// a consistent rewrite of receipt k (its hash recomputed) is indistinguishable from an edited link in receipt k+1.
// - A receipt is named (scope `receipt`) only when its own record fails its check: its hash over its body, or the
//   audit record written for it. Its row still takes its place, so the receipts after it keep checking.
// - Anything else is ambiguous: a row missing, duplicated, reordered or that cannot be read, a link or number that
//   does not follow, or a head that disagrees. It is one chain-level break (scope `chain`) per segment, placed at the
//   link that fails, "between #k and #k+1", naming neither receipt; the segment it is in is not walked further.
// - A later segment starts with a receipt whose `opens` records the break Studio saw before writing it, at a
//   number above every number used before. Its segment declares that break, so the chain never verifies again.

import type {
  StudioReceipt, StudioReceiptBreak, StudioReceiptBreakReason, StudioReceiptSegmentStart, StudioReceiptVerification
} from "@omega/studio-protocol";
import { envelopeMatches, receiptOfEntry, studioReceiptHash, type StudioReceiptRow } from "./receipt-chain.js";

/** The stored head: how many rows the audit file held and the newest receipt's hash, after the last append. */
export interface StudioReceiptHead { readonly height: number; readonly lastHash: string | null }

/** Where the next receipt goes. */
export interface StudioReceiptPlace {
  readonly segment: number;
  readonly seq: number;
  readonly previousHash: string | null;
  readonly opens: StudioReceiptSegmentStart | null;
}

export const FIRST_RECEIPT_PLACE: StudioReceiptPlace = { segment: 1, seq: 1, previousHash: null, opens: null };

export interface StudioReceiptChainCheck {
  readonly verification: StudioReceiptVerification;
  /** Where the next receipt goes: on in the last segment, or, when that is broken, the start of a new one. */
  readonly next: StudioReceiptPlace;
}

interface Segment {
  readonly number: number;
  /** The number of the last row placed in the segment. */
  tipSeq: number;
  /** The hash that row carries: the next receipt links to it. */
  tipHash: string | null;
  /** Rows that check, by storage index, for the head comparison. */
  readonly verified: Array<{ readonly index: number; readonly seq: number; readonly hash: string }>;
  broken?: StudioReceiptBreak;
}

/**
 * What a chain-level break says: where the link fails, never which side of it changed (an unkeyed chain cannot
 * tell). A break the stored head shows can also be an edit of the head itself, and says so.
 */
export function chainBreakMessage(afterSeq: number, reason: StudioReceiptBreakReason): string {
  const where = afterSeq === 0 ? "The receipt chain breaks at its start: #1 was edited, or receipts were removed or reordered"
    : `The receipt chain breaks between #${afterSeq} and #${afterSeq + 1}: one of these was edited, or receipts were removed or reordered`;
  return reason === "head_mismatch" ? `${where}, or the chain's stored head was edited` : where;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const REASONS: ReadonlySet<string> = new Set<StudioReceiptBreakReason>([
  "unreadable", "out_of_order", "previous_hash_mismatch", "hash_mismatch", "envelope_mismatch", "head_mismatch"
]);
/** The reason a segment start records, as stored: anything that is not a reason (a forged opener) counts as out of order. */
const breakReason = (value: unknown): StudioReceiptBreakReason =>
  typeof value === "string" && REASONS.has(value) ? value as StudioReceiptBreakReason : "out_of_order";
const hashOf = (receipt: StudioReceipt): string | null => (typeof receipt.hash === "string" ? receipt.hash : null);

/** Checks the stored rows. `head` is the stored head, null when the file has none, undefined for a log kept in memory. */
export function checkReceiptChain(
  rows: readonly StudioReceiptRow[], head: StudioReceiptHead | null | undefined, checkedAt: string
): StudioReceiptChainCheck {
  const breaks: StudioReceiptBreak[] = [];
  const ids = new Map<string, number>();
  for (const row of rows) {
    const id = "unreadable" in row ? undefined : receiptOfEntry(row)?.id;
    if (typeof id === "string") ids.set(id, (ids.get(id) ?? 0) + 1);
  }
  let segment: Segment | undefined;
  let segments = 1;
  let maxSeq = 0;
  let maxSegment = 1;
  const open = (number: number, seq: number, hash: string | null, index: number): Segment =>
    ({ number, tipSeq: seq, tipHash: hash, verified: hash === null ? [] : [{ index, seq, hash }] });
  // By default the break is at the link after the last row placed: the row that does not follow it, or is missing.
  const chainBreak = (reason: StudioReceiptBreakReason, within: Segment | undefined = segment, afterSeq?: number): void => {
    const current = within ?? (segment = { number: 1, tipSeq: 0, tipHash: null, verified: [] });
    if (current.broken !== undefined) return;
    const after = afterSeq ?? current.tipSeq;
    current.broken = {
      scope: "chain", segment: current.number, seq: after + 1, afterSeq: after, receiptId: null, receiptHash: null, reason,
      message: chainBreakMessage(after, reason)
    };
    breaks.push(current.broken);
  };

  for (const [index, row] of rows.entries()) {
    const stored = "unreadable" in row ? undefined : receiptOfEntry(row);
    if ("unreadable" in row || stored === undefined) { chainBreak("unreadable"); continue; }
    const own = ownFailure(row, stored);
    // A receipt written before segments existed carries neither field: it is in segment 1 and opens none.
    const receipt: StudioReceipt = {
      ...stored, segment: stored.segment === undefined ? 1 : stored.segment, opens: stored.opens === undefined ? null : stored.opens
    };
    if (own !== undefined) {
      const place = Math.max(1, segment === undefined ? 1 : segment.broken === undefined || !isCount(receipt.seq) ? segment.tipSeq + 1 : receipt.seq);
      if (typeof receipt.id === "string" && ids.get(receipt.id) === 1) {
        breaks.push({
          scope: "receipt", segment: segment?.number ?? 1, seq: place, afterSeq: place - 1, receiptId: receipt.id, receiptHash: hashOf(receipt), reason: own,
          message: own === "hash_mismatch" ? `Receipt ${place} was changed after it was written`
            : `Receipt ${place}'s audit record no longer matches the receipt it carries`
        });
      } else {
        chainBreak(own); // another row carries the same id: duplicated, not this receipt alone
      }
      // The row keeps its place: the receipt after it links to the hash it carries.
      if (segment === undefined) segment = { ...open(1, 1, hashOf(receipt), index), verified: [] };
      else if (segment.broken === undefined) { segment.tipSeq += 1; segment.tipHash = hashOf(receipt); }
      continue;
    }
    if (startsSegment(receipt, segment, maxSeq, maxSegment)) {
      const previous = segment ?? { number: 1, tipSeq: 0, tipHash: null, verified: [] };
      chainBreak(breakReason(receipt.opens!.reason), previous, Math.min(receipt.opens!.afterSeq, previous.tipSeq));
      segment = open(receipt.segment, receipt.seq, receipt.hash, index);
      segments += 1;
    } else if (segment === undefined) {
      if (receipt.seq === 1 && receipt.segment === 1 && receipt.previousHash === null && receipt.opens === null) segment = open(1, 1, receipt.hash, index);
      else chainBreak(receipt.seq === 1 ? "previous_hash_mismatch" : "out_of_order");
    } else if (segment.broken === undefined) {
      const follows = receipt.segment === segment.number && receipt.seq === segment.tipSeq + 1 && receipt.opens === null;
      if (follows && receipt.previousHash === segment.tipHash) {
        segment.tipSeq = receipt.seq;
        segment.tipHash = receipt.hash;
        segment.verified.push({ index, seq: receipt.seq, hash: receipt.hash });
      } else {
        chainBreak(follows ? "previous_hash_mismatch" : "out_of_order");
      }
    }
    if (isCount(receipt.seq)) maxSeq = Math.max(maxSeq, receipt.seq);
    if (isCount(receipt.segment)) maxSegment = Math.max(maxSegment, receipt.segment);
  }
  if (head !== undefined) checkHead(rows, head, segment, chainBreak);

  const last = segment;
  const ending = last?.broken;
  const next: StudioReceiptPlace = last === undefined ? FIRST_RECEIPT_PLACE
    : ending === undefined ? { segment: last.number, seq: last.tipSeq + 1, previousHash: last.tipHash, opens: null }
      : {
        segment: Math.max(maxSegment, last.number) + 1,
        seq: Math.max(maxSeq, last.tipSeq, rows.length, head !== undefined && head !== null && isCount(head.height) ? head.height : 0) + 1,
        previousHash: null, opens: { afterSeq: ending.afterSeq, reason: ending.reason }
      };
  const ordered = [...breaks.filter((item) => item.scope === "chain"), ...breaks.filter((item) => item.scope === "receipt")];
  return { verification: { ok: breaks.length === 0, length: rows.length, checkedAt, break: ordered[0] ?? null, breaks, segments }, next };
}

/** Why a receipt's own record fails its check, or undefined when it holds. */
function ownFailure(row: Extract<StudioReceiptRow, { authorization: unknown }>, receipt: StudioReceipt): "hash_mismatch" | "envelope_mismatch" | undefined {
  const { hash, ...body } = receipt;
  if (typeof hash !== "string" || hash !== studioReceiptHash(body)) return "hash_mismatch";
  return envelopeMatches(row.authorization, receipt) ? undefined : "envelope_mismatch";
}

/** A receipt that opens a later segment: no link back, the break it starts after, and numbers above all before it. */
function startsSegment(receipt: StudioReceipt, segment: Segment | undefined, maxSeq: number, maxSegment: number): boolean {
  const opens = receipt.opens as unknown;
  if (typeof opens !== "object" || opens === null) return false;
  const { afterSeq } = opens as Partial<StudioReceiptSegmentStart>;
  return receipt.previousHash === null && isCount(afterSeq) && isCount(receipt.seq) && receipt.seq > Math.max(maxSeq, segment?.tipSeq ?? 0) &&
    isCount(receipt.segment) && receipt.segment > Math.max(maxSegment, segment?.number ?? 1);
}

/**
 * The end of the walk against the stored head. When the last segment still checks but the file now holds another
 * number of rows, or its newest row carries another hash, rows were removed, added or rewritten at the end: the
 * break is after the newest receipt that checks below the head's height (or at it, when that receipt is still
 * there and rows were only added after it).
 */
function checkHead(
  rows: readonly StudioReceiptRow[], head: StudioReceiptHead | null, segment: Segment | undefined,
  chainBreak: (reason: StudioReceiptBreakReason, within?: Segment, afterSeq?: number) => void
): void {
  const valid = head !== null && isCount(head.height) && (head.lastHash === null || typeof head.lastHash === "string");
  if (segment === undefined) {
    if (!valid || head.height !== 0) chainBreak("head_mismatch", undefined, 0);
    return;
  }
  if (segment.broken !== undefined) return;
  if (!valid) { chainBreak("head_mismatch", segment); return; }
  const newest = rows.at(-1);
  const newestReceipt = newest === undefined || "unreadable" in newest ? undefined : receiptOfEntry(newest);
  const newestHash = newestReceipt === undefined ? undefined : hashOf(newestReceipt);
  if (head.height === rows.length && head.lastHash === newestHash) return;
  const atHead = segment.verified.find((row) => row.index === head.height - 1 && row.hash === head.lastHash);
  const below = segment.verified.filter((row) => row.index < head.height - 1).at(-1);
  const floor = segment.number === 1 ? 0 : (segment.verified[0]?.seq ?? 1) - 1;
  chainBreak("head_mismatch", segment, atHead?.seq ?? below?.seq ?? floor);
}
