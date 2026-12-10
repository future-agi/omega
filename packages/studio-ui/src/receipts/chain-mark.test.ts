// The audit trail's marks, pure: a receipt is marked broken only when verify names it (scope `receipt`), by the id
// and hash its stored row carries (a missing hash is null on both sides); a chain-level break marks no row, and while
// the chain does not verify no receipt is shown as checked (an unkeyed chain cannot say which side of a break
// changed, and a row's own segment field could be forged to claim a segment that holds).
import { describe, expect, it } from "vitest";
import type { StudioReceiptBreak, StudioReceiptVerification } from "@omega/studio-protocol/client";
import { breaksByScope, breakWords, isBrokenReceipt, receiptCheck, segmentStartText } from "./chain-mark.js";

const check = (segments: number, ...breaks: StudioReceiptBreak[]): StudioReceiptVerification =>
  ({ ok: breaks.length === 0, length: 4, checkedAt: "2026-10-14T00:00:00.000Z", break: breaks[0] ?? null, breaks, segments });
const own = (seq: number, receiptId: string, receiptHash: string | null): StudioReceiptBreak =>
  ({
    scope: "receipt", segment: 1, seq, afterSeq: seq - 1, receiptId, receiptHash, reason: "hash_mismatch",
    message: `Receipt ${seq} was changed after it was written`
  });
const chain = (afterSeq: number, segment = 1): StudioReceiptBreak => ({
  scope: "chain", segment, seq: afterSeq + 1, afterSeq, receiptId: null, receiptHash: null, reason: "previous_hash_mismatch",
  message: `The receipt chain breaks between #${afterSeq} and #${afterSeq + 1}: one of these was edited, or receipts were removed or reordered`
});
type Listed = { id: string; seq: number; segment?: number; hash?: unknown };
const marked = (verification: StudioReceiptVerification, list: readonly Listed[]) =>
  list.filter((receipt) => isBrokenReceipt(verification, receipt as never)).map((receipt) => receipt.id);
const states = (verification: StudioReceiptVerification, list: readonly Listed[]) =>
  Object.fromEntries(list.map((receipt) => [receipt.id, receiptCheck(verification, receipt as never)]));

describe("the audit trail's marks", () => {
  it("marks the receipt whose own record fails, by id and hash, even when its own seq field says another place", () => {
    const list = [{ id: "c", seq: 3, hash: "h3" }, { id: "b", seq: 7, hash: "h2" }, { id: "a", seq: 1, hash: "h1" }];
    expect(marked(check(1, own(2, "b", "h2")), list)).toEqual(["b"]);
  });

  it("C4: marks a named receipt whose stored hash was removed (null in the break, absent in the list) or is not text", () => {
    expect(marked(check(1, own(2, "b", null)), [{ id: "b", seq: 2 }, { id: "a", seq: 1, hash: "h1" }])).toEqual(["b"]);
    expect(marked(check(1, own(2, "b", null)), [{ id: "b", seq: 2, hash: 42 }])).toEqual(["b"]);
  });

  it("does not mark a listed receipt that has the named id but another hash (a row rewritten to carry it)", () => {
    expect(marked(check(1, own(3, "b", "h-forged")), [{ id: "b", seq: 2, hash: "h2" }])).toEqual([]);
  });

  it("marks no row for a chain-level break, even when a listed receipt sits at the break's place or two share a seq", () => {
    const list = [{ id: "new", seq: 3, hash: "hn" }, { id: "c", seq: 3, hash: "h3" }, { id: "b", seq: 2, hash: "h2" }, { id: "a", seq: 1, hash: "h1" }];
    expect(marked(check(1, chain(1)), list)).toEqual([]);
    expect(breaksByScope(check(1, chain(1), own(2, "b", "h2")))).toMatchObject({ chain: [{ afterSeq: 1 }], receipts: [{ receiptId: "b" }] });
  });

  it("C1: while the chain does not verify no receipt is shown as checked, on either side of a break or in a segment its own field claims", () => {
    const list = [{ id: "s2", seq: 6, segment: 2, hash: "h6" }, { id: "r3", seq: 3, segment: 1, hash: "h3" }, { id: "r2", seq: 2, segment: 1, hash: "h2" },
      { id: "r1", seq: 1, hash: "h1" }];
    expect(states(check(2, chain(2)), list)).toEqual({ s2: "unchecked", r3: "unchecked", r2: "unchecked", r1: "unchecked" });
    expect(states(check(1, own(2, "r2", "h2")), list)).toEqual({ s2: "unchecked", r3: "unchecked", r2: "broken", r1: "unchecked" });
    expect(states(check(1), list)).toEqual({ s2: "checked", r3: "checked", r2: "checked", r1: "checked" });
  });

  it("words the start of a later segment as a place between two receipts, naming neither as the edited one", () => {
    expect(segmentStartText(2, 1)).toBe("Starts segment 2: written after the chain broke between #1 and #2.");
    expect(segmentStartText(3, 0)).toBe("Starts segment 3: written after the chain broke at its start.");
  });
});

describe("the run record's words for a break (STUDIO-10X §4: run record and entries, never receipts)", () => {
  it("says where a chain breaks and which entry's own record fails, in its own words and never the server's", () => {
    expect(breakWords(chain(2))).toBe("The run record breaks between #2 and #3: one of these was edited, or entries were removed or reordered");
    expect(breakWords(chain(0))).toBe("The run record breaks at its start: #1 was edited, or entries were removed or reordered");
    expect(breakWords({ ...chain(3), reason: "head_mismatch" })).toMatch(/, or the record's stored head was edited$/);
    expect(breakWords(own(2, "r2", "h2"))).toBe("Entry 2 was changed after it was written");
    expect(breakWords({ ...own(2, "r2", "h2"), reason: "envelope_mismatch" })).toBe("Entry 2's stored record no longer matches the entry it carries");
    for (const item of [chain(2), chain(0), own(2, "r2", "h2")]) expect(breakWords(item)).not.toMatch(/[Rr]eceipt|audit/);
  });
});
