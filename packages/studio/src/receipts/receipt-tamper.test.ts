// The audit trail's tamper evidence, frozen (W6 verify rounds 3 and 4): StudioReceiptLog on real audit files edited
// with node:sqlite, while omega dev is stopped (close, edit, open again) or while it runs (edit under the open log).
// No server, no model (deterministic). The rules: a receipt is named only when its own record fails its check; a
// removed, duplicated or reordered row is one chain-level break at the link that fails ("The receipt chain breaks
// between #k and #k+1: ...") that names neither receipt; the stored head (rows and newest hash, written with each
// append) catches the newest rows removed; and the first write after a break starts a new segment at a number no
// receipt ever had. receipt-unkeyed.test.ts holds the unkeyed chain's limits (C1-C4).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioReceipt, StudioReceiptVerification } from "@omega/studio-protocol";
import { openStudioSqlite } from "../store/sqlite.js";
import { StudioReceiptLog } from "./receipt-log.js";

const dirs: string[] = [];
const logs: StudioReceiptLog[] = [];
afterEach(() => {
  for (const log of logs.splice(0)) log.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const clock = () => new Date("2026-10-14T00:00:00.000Z");
const draft = (summary: string) => ({ action: "write" as const, operationId: "test", summary });
const SEQ = "json_extract(authorization_json, '$.metadata.studioReceipt.seq')";
/** A chain-level break's words: where the link fails; one the stored head shows may be an edit of the head too. */
const between = (k: number, head = false) =>
  `The receipt chain breaks between #${k} and #${k + 1}: one of these was edited, or receipts were removed or reordered` +
  `${head ? ", or the chain's stored head was edited" : ""}`;

async function opened(file: string): Promise<StudioReceiptLog> {
  const log = await StudioReceiptLog.open(file, clock);
  logs.push(log);
  return log;
}

/** A fresh audit file holding receipts 1-3, and the log still open on it. */
async function seeded(tag: string): Promise<{ file: string; log: StudioReceiptLog; chain: StudioReceipt[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-receipt-tamper-"));
  dirs.push(dir);
  const file = path.join(dir, "studio-audit.sqlite");
  const log = await opened(file);
  const chain = [];
  for (const n of [1, 2, 3]) chain.push(await log.append(draft(`${tag} write ${n}`)));
  expect(chain.map((receipt) => receipt.seq)).toEqual([1, 2, 3]);
  expect((await log.verify()).ok).toBe(true);
  return { file, log, chain };
}

/** Runs one statement on the audit file through its own connection, as an editor would; returns the rows it changed. */
async function edit(file: string, statement: string, ...params: Array<string | number>): Promise<number> {
  const db = await openStudioSqlite(file);
  try { return Number(db.prepare(statement).run(...params).changes); } finally { db.close(); }
}

async function entryIds(file: string): Promise<string[]> {
  const db = await openStudioSqlite(file);
  try { return db.prepare("SELECT entry_id FROM omega_audit_log ORDER BY entry_id").all().map((row) => String(row.entry_id)); }
  finally { db.close(); }
}

const named = (check: StudioReceiptVerification) =>
  (check.breaks ?? []).filter((item) => item.scope === "receipt").map((item) => item.receiptId);
const chainBreaks = (check: StudioReceiptVerification) =>
  (check.breaks ?? []).filter((item) => item.scope === "chain").map((item) => ({ segment: item.segment, afterSeq: item.afterSeq, message: item.message }));
const seqs = async (log: StudioReceiptLog) => (await log.list()).receipts.map((receipt) => receipt.seq);

/** The first receipt of segment 2: a number no receipt had, no link back, and the break it starts after. */
function expectSegmentStart(receipt: StudioReceipt, seq: number, afterSeq: number): void {
  expect(receipt).toMatchObject({ seq, segment: 2, previousHash: null, opens: { afterSeq } });
}

describe("the audit trail's tamper evidence (frozen design: a stored head, chain-level breaks, new segments)", () => {
  it("X1: a middle receipt deleted while omega dev is stopped, then a write: segment 2 starts at 4, one chain-level break after #1, nothing named",
    async () => {
      const orders = new Set<string>();
      for (let trial = 0; trial < 40 && orders.size < 2; trial += 1) {
        const { file, log, chain } = await seeded(`x1-${trial}`);
        log.close();
        expect(await edit(file, `DELETE FROM omega_audit_log WHERE ${SEQ} = 2`)).toBe(1);
        const again = await opened(file);
        const next = await again.append(draft(`x1-${trial} after the deletion`));
        // Core numbers a row by the row count, so the new row shares receipt 3's position prefix; only the
        // fingerprint orders the two ids, and both orders must give the same answer.
        const ids = await entryIds(file);
        const newId = `audit-000000000002-${next.hash.slice(0, 12)}`;
        const thirdId = `audit-000000000002-${chain[2]!.hash.slice(0, 12)}`;
        expect(ids.filter((id) => id === newId || id === thirdId).length, "both rows share position 2's prefix").toBe(2);
        orders.add(newId < thirdId ? "new row sorts before receipt 3" : "after");
        expectSegmentStart(next, 4, 1);
        expect(await seqs(again), "no seq is listed twice").toEqual([4, 3, 1]);
        const check = await again.verify();
        expect(check).toMatchObject({ ok: false, length: 3, break: { scope: "chain", afterSeq: 1, receiptId: null } });
        expect(chainBreaks(check)).toEqual([{ segment: 1, afterSeq: 1, message: between(1) }]);
        expect(named(check), "no receipt is named: not the new one, not receipt 3").toEqual([]);
        expect(check.segments).toBe(2);
        expect(chain[2]!.id).not.toBe(next.id);
      }
      expect([...orders].sort(), "both storage orders of the new row against receipt 3's entry id were tried")
        .toEqual(["after", "new row sorts before receipt 3"]);
    });

  it("X2: a middle receipt deleted while omega dev runs, then a write: segment 2 starts at 4, one chain-level break after #1, nothing named",
    async () => {
      for (let trial = 0; trial < 8; trial += 1) {
        const { file, log } = await seeded(`x2-${trial}`);
        expect(await edit(file, `DELETE FROM omega_audit_log WHERE ${SEQ} = 2`)).toBe(1);
        const next = await log.append(draft(`x2-${trial} after the deletion`));
        expectSegmentStart(next, 4, 1);
        const check = await log.verify();
        expect(check).toMatchObject({ ok: false, length: 3, break: { scope: "chain", afterSeq: 1, receiptId: null } });
        expect(chainBreaks(check)).toEqual([{ segment: 1, afterSeq: 1, message: between(1) }]);
        expect(named(check)).toEqual([]);
        expect(new Set(await seqs(log)).size, "no seq is listed twice").toBe((await seqs(log)).length);
      }
    });

  it("D1: a receipt's own seq field changed (middle 2->7, newest 3->7) is the one receipt named, by its own hash; the next write continues at 4",
    async () => {
      for (const target of [1, 2]) {
        for (const restart of [true, false]) {
          const { file, log, chain } = await seeded(`d1-${target}-${restart}`);
          const edited = chain[target]!;
          if (restart) log.close();
          expect(await edit(file, `UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.seq', 7)
            WHERE ${SEQ} = ?`, edited.seq)).toBe(1);
          const current = restart ? await opened(file) : log;
          const what = `seq ${edited.seq} -> 7${restart ? " while stopped" : " while running"}`;
          const before = await current.verify();
          expect(before, what).toMatchObject({
            ok: false, length: 3, break: { scope: "receipt", seq: edited.seq, receiptId: edited.id, receiptHash: edited.hash, reason: "hash_mismatch" }
          });
          expect(chainBreaks(before), what).toEqual([]);
          const next = await current.append(draft(`d1 next ${what}`));
          expect(next, what).toMatchObject({ seq: 4, segment: 1, previousHash: chain[2]!.hash, opens: null });
          const after = await current.verify();
          expect(named(after), what).toEqual([edited.id]);
          expect(chainBreaks(after), what).toEqual([]);
        }
      }
    });

  it("D2: the newest receipt stripped or made unreadable, or a middle one unreadable: one chain-level break, nothing named, segment 2 at 4",
    async () => {
      const cases = [
        { what: "newest receipt stripped", seq: 3, set: "json_remove(authorization_json, '$.metadata.studioReceipt')", afterSeq: 2 },
        { what: "newest row unreadable", seq: 3, set: "'{not json'", afterSeq: 2 },
        { what: "middle row unreadable", seq: 2, set: "'{not json'", afterSeq: 1 }
      ];
      for (const { what, seq, set, afterSeq } of cases) {
        for (const restart of [true, false]) {
          const { file, log } = await seeded(`d2-${seq}-${restart}`);
          if (restart) log.close();
          expect(await edit(file, `UPDATE omega_audit_log SET authorization_json = ${set} WHERE ${SEQ} = ?`, seq), what).toBe(1);
          const current = restart ? await opened(file) : log;
          const label = `${what}${restart ? " while stopped" : " while running"}`;
          const message = between(afterSeq);
          const before = await current.verify();
          expect(before, label).toMatchObject({ ok: false, length: 3, break: { scope: "chain", afterSeq, receiptId: null } });
          expect(chainBreaks(before), label).toEqual([{ segment: 1, afterSeq, message }]);
          const next = await current.append(draft(`d2 next ${label}`));
          expectSegmentStart(next, 4, afterSeq);
          const after = await current.verify();
          expect(chainBreaks(after), label).toEqual([{ segment: 1, afterSeq, message }]);
          expect(named(after), label).toEqual([]);
          expect((await current.list()).total, label).toBe(4);
        }
      }
    });

  it("the newest receipt deleted (while stopped or while running): the head catches it before any write; the next write is segment 2 at 4",
    async () => {
      for (const restart of [true, false]) {
        const label = restart ? "while stopped" : "while running";
        const { file, log, chain } = await seeded(`newest-${restart}`);
        if (restart) log.close();
        expect(await edit(file, `DELETE FROM omega_audit_log WHERE ${SEQ} = 3`), label).toBe(1);
        const current = restart ? await opened(file) : log;
        const message = between(2, true);
        const before = await current.verify();
        expect(before, label).toMatchObject({ ok: false, length: 2, break: { scope: "chain", afterSeq: 2, receiptId: null, reason: "head_mismatch" } });
        expect(chainBreaks(before), label).toEqual([{ segment: 1, afterSeq: 2, message }]);
        const next = await current.append(draft(`newest next ${label}`));
        expectSegmentStart(next, 4, 2);
        expect(next.id).not.toBe(chain[2]!.id);
        const after = await current.verify();
        expect(after, label).toMatchObject({ ok: false, length: 3, segments: 2 });
        expect(chainBreaks(after), label).toEqual([{ segment: 1, afterSeq: 2, message }]);
        expect(named(after), label).toEqual([]);
      }
    });

  it("while omega dev runs, the newest receipt deleted or rewritten and then a write with no verify between: the write still starts segment 2",
    async () => {
      const { receiptAuthorization, studioReceiptHash } = await import("./receipt-chain.js");
      const rewrite = (receipt: StudioReceipt) => {
        const { hash: _old, ...body } = { ...receipt, summary: "rewritten" };
        return JSON.stringify(receiptAuthorization({ ...body, hash: studioReceiptHash(body) }));
      };
      for (const what of ["deleted", "rewritten"] as const) {
        const { file, log, chain } = await seeded(`pre-append-${what}`);
        const changed = what === "deleted"
          ? await edit(file, `DELETE FROM omega_audit_log WHERE ${SEQ} = 3`)
          : await edit(file, `UPDATE omega_audit_log SET authorization_json = ? WHERE ${SEQ} = 3`, rewrite(chain[2]!));
        expect(changed, what).toBe(1);
        const next = await log.append(draft(`after the newest was ${what}`));
        expectSegmentStart(next, 4, 2);
        const check = await log.verify();
        expect(chainBreaks(check), what).toEqual([{ segment: 1, afterSeq: 2, message: between(2, true) }]);
        expect(named(check), what).toEqual([]);
      }
    });

  it("the head dropped with the newest receipt deleted: a chain-level break after #2, never a fresh anchor; the next write is segment 2",
    async () => {
      const head = "DROP TABLE studio_receipt_head";
      const newest = `DELETE FROM omega_audit_log WHERE ${SEQ} = 3`;
      for (const restart of [true, false]) {
        const label = restart ? "while stopped" : "while running";
        const { file, log } = await seeded(`head-dropped-${restart}`);
        if (restart) log.close();
        await edit(file, head);
        expect(await edit(file, newest), label).toBe(1);
        const current = restart ? await opened(file) : log;
        const message = between(2, true);
        if (restart) {
          const before = await current.verify();
          expect(before, label).toMatchObject({ ok: false, length: 2, break: { scope: "chain", afterSeq: 2, receiptId: null, reason: "head_mismatch" } });
        }
        const next = await current.append(draft(`after the head was dropped ${label}`));
        // Running, the process still knows it wrote receipt 3; stopped, with the head and receipt 3 both gone, nothing
        // records that number, so the segment starts after the rows that are left.
        expectSegmentStart(next, restart ? 3 : 4, 2);
        const after = await current.verify();
        expect(chainBreaks(after), label).toEqual([{ segment: 1, afterSeq: 2, message }]);
        expect(named(after), label).toEqual([]);
        expect(after.segments, label).toBe(2);
      }
    });

  it("a stored row copied into a second row with a changed body: the two share an id, so nothing is named and the chain breaks after #3", async () => {
    const { file, log, chain } = await seeded("duplicate");
    log.close();
    expect(await edit(file, `INSERT INTO omega_audit_log (entry_id, recorded_at, authorization_json)
      SELECT 'audit-000000000003-copy', recorded_at, json_set(authorization_json, '$.metadata.studioReceipt.summary', 'copied and changed')
      FROM omega_audit_log WHERE ${SEQ} = 2`)).toBe(1);
    const check = await (await opened(file)).verify();
    expect(check).toMatchObject({ ok: false, length: 4, break: { scope: "chain", afterSeq: 3, receiptId: null } });
    expect(named(check), "the untampered receipt 2 shares the copy's id, so it is not named").toEqual([]);
    expect(chain[1]!.id).toBeTruthy();
  });

  it("a consistent rewrite of the newest receipt (hash and record recomputed) still disagrees with the stored head", async () => {
    const { file, log, chain } = await seeded("rewrite");
    log.close();
    const db = await openStudioSqlite(file);
    try {
      const { receiptAuthorization, studioReceiptHash } = await import("./receipt-chain.js");
      const { hash: _old, ...body } = { ...chain[2]!, summary: "rewritten" };
      const rewritten = { ...body, hash: studioReceiptHash(body) };
      expect(Number(db.prepare(`UPDATE omega_audit_log SET authorization_json = ? WHERE ${SEQ} = 3`)
        .run(JSON.stringify(receiptAuthorization(rewritten))).changes)).toBe(1);
    } finally { db.close(); }
    const check = await (await opened(file)).verify();
    expect(check).toMatchObject({ ok: false, break: { scope: "chain", afterSeq: 2, receiptId: null, reason: "head_mismatch" } });
    expect(named(check)).toEqual([]);
  });

  it("an untouched chain verifies with one segment, and a later write after reopening continues it", async () => {
    const { file, log, chain } = await seeded("clean");
    log.close();
    const again = await opened(file);
    expect(await again.verify()).toMatchObject({ ok: true, length: 3, break: null, breaks: [], segments: 1 });
    expect(await again.append(draft("clean 4"))).toMatchObject({ seq: 4, segment: 1, previousHash: chain[2]!.hash, opens: null });
    expect(await again.verify()).toMatchObject({ ok: true, length: 4, segments: 1 });
  });
});
