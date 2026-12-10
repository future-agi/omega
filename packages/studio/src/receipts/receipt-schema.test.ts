// The audit file's schema edited behind Studio's back, and the list when a receipt id is duplicated (W6 close-out,
// V1 and V3 of verify-continue2): StudioReceiptLog on real audit files edited with node:sqlite, while omega dev runs
// (edit under the open log) or while it is stopped (close, edit, open again). No server, no model (deterministic).
// - V1: SQLite names are case-insensitive, so a table, view, index or trigger named like the head table or its
//   trigger in another case IS that object; and the file is Studio's alone, so any trigger on its two tables that
//   Studio did not write is removed. Studio puts its own back before every append and when it opens the file, so
//   every write is still receipted, and a head left untouched starts no new segment.
// - V3: the list has one entry per stored row, keyed by the row's audit entry id (`rowId`), so a row whose receipt id
//   was set to another receipt's never hides that other receipt.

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

async function opened(file: string): Promise<StudioReceiptLog> {
  const log = await StudioReceiptLog.open(file, clock);
  logs.push(log);
  return log;
}

async function seeded(tag: string, length: number): Promise<{ file: string; log: StudioReceiptLog; chain: StudioReceipt[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-receipt-schema-"));
  dirs.push(dir);
  const file = path.join(dir, "studio-audit.sqlite");
  const log = await opened(file);
  const chain = [];
  for (let n = 1; n <= length; n += 1) chain.push(await log.append(draft(`${tag} write ${n}`)));
  expect((await log.verify()).ok).toBe(true);
  return { file, log, chain };
}

/** Runs statements on the audit file through its own connection, as an editor would; returns the last one's changes. */
async function edit(file: string, ...statements: string[]): Promise<number> {
  const db = await openStudioSqlite(file);
  try {
    let changed = 0;
    for (const statement of statements) changed = Number(db.prepare(statement).run().changes);
    return changed;
  } finally { db.close(); }
}

async function read<T>(file: string, query: string): Promise<T[]> {
  const db = await openStudioSqlite(file);
  try { return db.prepare(query).all() as T[]; } finally { db.close(); }
}

const chainBreaks = (check: StudioReceiptVerification) => check.breaks.filter((item) => item.scope === "chain").map((item) => [item.segment, item.afterSeq]);
const named = (check: StudioReceiptVerification) => check.breaks.filter((item) => item.scope === "receipt").map((item) => item.receiptId);
const REFUSE = "BEGIN SELECT RAISE(ABORT, 'refused'); END";
const DROP_OURS = ["DROP TRIGGER studio_receipt_head_on_append", "DROP TABLE studio_receipt_head"];

/** `head`: the edit leaves the stored head as it was (no new segment), or replaces the head table (segment 2 at 4). */
const V1_CASES: ReadonlyArray<{ readonly what: string; readonly statements: readonly string[]; readonly head: "kept" | "replaced" }> = [
  { what: "the trigger replaced by one named in another case that refuses inserts", head: "kept", statements: [
    "DROP TRIGGER studio_receipt_head_on_append", `CREATE TRIGGER STUDIO_RECEIPT_HEAD_ON_APPEND AFTER INSERT ON omega_audit_log ${REFUSE}`] },
  { what: "the trigger's name taken, in another case, by a trigger on another table", head: "kept", statements: [
    "DROP TRIGGER studio_receipt_head_on_append", "CREATE TABLE elsewhere (x INTEGER)",
    "CREATE TRIGGER Studio_Receipt_Head_On_Append AFTER INSERT ON elsewhere BEGIN SELECT 1; END"] },
  { what: "the head table replaced by a table of another shape named in another case", head: "replaced", statements: [
    ...DROP_OURS, "CREATE TABLE Studio_Receipt_Head (x INTEGER)"] },
  { what: "the head table replaced by a view named in another case", head: "replaced", statements: [
    ...DROP_OURS, "CREATE VIEW STUDIO_RECEIPT_HEAD AS SELECT 1 AS id, 0 AS height, NULL AS last_hash"] },
  { what: "the head table's name taken, in another case, by an index", head: "replaced", statements: [
    ...DROP_OURS, "CREATE INDEX Studio_Receipt_Head ON omega_audit_log(recorded_at)"] },
  { what: "a trigger of someone else's that refuses inserts into the log", head: "kept", statements: [
    `CREATE TRIGGER someone_else_refuses AFTER INSERT ON omega_audit_log ${REFUSE}`] },
  { what: "a trigger of someone else's that refuses inserts into the head, named on the table in another case", head: "kept", statements: [
    `CREATE TRIGGER someone_else_head BEFORE INSERT ON Studio_Receipt_Head ${REFUSE}`] },
  { what: "a trigger of someone else's that freezes the head (BEFORE UPDATE, RAISE(IGNORE))", head: "kept", statements: [
    "CREATE TRIGGER someone_else_freeze BEFORE UPDATE ON studio_receipt_head BEGIN SELECT RAISE(IGNORE); END"] }
];

describe("V1: the head table and trigger are found whatever their case, and no trigger of someone else's stops receipting", () => {
  for (const { what, statements, head } of V1_CASES) {
    for (const restart of [false, true]) {
      it(`${what}, ${restart ? "while omega dev is stopped" : "while omega dev runs"}: every write is receipted`, async () => {
        const { file, log, chain } = await seeded(`v1-${restart}`, 3);
        if (restart) log.close();
        await edit(file, ...statements);
        const current = restart ? await opened(file) : log;
        const a = await current.append(draft("first write after the edit"));
        const b = await current.append(draft("second write after the edit"));
        expect(b).toMatchObject({ segment: a.segment, seq: a.seq + 1, previousHash: a.hash, opens: null });
        const check = await current.verify();
        expect(named(check)).toEqual([]);
        if (head === "kept") {
          expect(a, "the head was untouched: the chain goes on in segment 1").toMatchObject({ seq: 4, segment: 1, previousHash: chain[2]!.hash, opens: null });
          expect(check).toMatchObject({ ok: true, length: 5, breaks: [], segments: 1 });
        } else {
          expect(a, "the head was replaced: segment 2 at 4")
            .toMatchObject({ seq: 4, segment: 2, previousHash: null, opens: { afterSeq: 3, reason: "head_mismatch" } });
          expect(check).toMatchObject({ ok: false, length: 5, segments: 2 });
          expect(chainBreaks(check), "one break, in segment 1; segment 2 holds").toEqual([[1, 3]]);
        }
        expect(await read(file, `SELECT type, name, tbl_name AS target FROM sqlite_master
          WHERE lower(name) IN ('studio_receipt_head', 'studio_receipt_head_on_append')
             OR (type = 'trigger' AND lower(tbl_name) IN ('omega_audit_log', 'studio_receipt_head')) ORDER BY type, name`),
          "Studio's own two objects, and no other trigger on its tables")
          .toEqual([
            { type: "table", name: "studio_receipt_head", target: "studio_receipt_head" },
            { type: "trigger", name: "studio_receipt_head_on_append", target: "omega_audit_log" }
          ]);
      });
    }
  }

  it("only the two tables' triggers are Studio's to drop: a trigger on another table of the file, and its table, are left alone", async () => {
    const { file, log } = await seeded("v1-elsewhere", 2);
    await edit(file, "CREATE TABLE notes (body TEXT)", "CREATE TRIGGER notes_refuse BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'no notes'); END",
      `CREATE TRIGGER someone_else_refuses AFTER INSERT ON omega_audit_log ${REFUSE}`);
    expect(await log.append(draft("after"))).toMatchObject({ seq: 3, segment: 1 });
    expect(await read(file, "SELECT type, name FROM sqlite_master WHERE name LIKE 'notes%' OR name LIKE 'someone_else%' ORDER BY name")).toEqual([
      { type: "table", name: "notes" }, { type: "trigger", name: "notes_refuse" }
    ]);
  });
});

describe("V3: the audit trail lists every stored row, keyed by its audit entry id", () => {
  for (const restart of [false, true]) {
    it(`receipt 2's id set to receipt 3's ${restart ? "while omega dev is stopped" : "while omega dev runs"}: all three rows are listed, the genuine #3 too`,
      async () => {
        const { file, log, chain } = await seeded(`v3-${restart}`, 3);
        if (restart) log.close();
        expect(await edit(file, `UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.id', '${chain[2]!.id}')
          WHERE ${SEQ} = 2`)).toBe(1);
        const current = restart ? await opened(file) : log;
        const check = await current.verify();
        expect(check).toMatchObject({ ok: false, length: 3, break: { scope: "chain", receiptId: null } });
        expect(named(check), "a duplicated id names no receipt").toEqual([]);
        const stored = (await read<{ entry_id: string }>(file, "SELECT entry_id FROM omega_audit_log ORDER BY rowid DESC")).map((row) => row.entry_id);
        const listed = await current.list();
        expect(listed.total).toBe(3);
        expect(listed.receipts.map((receipt) => receipt.seq), "newest first, one per stored row").toEqual([3, 2, 1]);
        expect(listed.receipts.map((receipt) => receipt.rowId), "each keyed by its row's entry id").toEqual(stored);
        expect(new Set(listed.receipts.map((receipt) => receipt.rowId)).size).toBe(3);
        expect(listed.receipts.filter((receipt) => receipt.id === chain[2]!.id).map((receipt) => receipt.hash), "both rows carrying #3's id")
          .toEqual([chain[2]!.hash, chain[1]!.hash]);
        expect((await current.list({ limit: 1 })).receipts[0], "the genuine #3 is the newest row").toMatchObject({ seq: 3, hash: chain[2]!.hash });
      });
  }

  it("rowId is the audit entry id on the list only: in memory too, and never on a receipt a write or a replay hands back", async () => {
    const memory = await StudioReceiptLog.open(":memory:", clock);
    logs.push(memory);
    const written = await memory.append(draft("in memory"));
    expect(Object.keys(written)).not.toContain("rowId");
    const [listed] = (await memory.list()).receipts;
    expect(listed).toMatchObject({ id: written.id, hash: written.hash });
    expect(typeof listed!.rowId).toBe("string");
    expect(Object.keys((await memory.latest(() => true))!)).not.toContain("rowId");
    expect(Object.keys((await memory.get(written.id))!)).not.toContain("rowId");
    const { file, log } = await seeded("v3-cache", 2);
    log.close();
    const again = await opened(file);
    expect(Object.keys((await again.latest(() => true))!)).not.toContain("rowId");
    const rows = (await read<{ entry_id: string }>(file, "SELECT entry_id FROM omega_audit_log ORDER BY rowid DESC")).map((row) => row.entry_id);
    expect((await again.list()).receipts.map((receipt) => receipt.rowId)).toEqual(rows);
  });
});
