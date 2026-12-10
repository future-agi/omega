// The audit trail as what it is, an UNKEYED local sha256 chain (W6 decision of 2026-10-14, regressions C1-C4 of
// verify-continue): StudioReceiptLog on real audit files edited with node:sqlite, while omega dev is stopped (close,
// edit, open again) or while it runs (edit under the open log). No server, no model (deterministic). The rules:
// - A consistent rewrite of receipt k is indistinguishable from an edited link in receipt k+1, so a chain-level
//   break names neither: "The receipt chain breaks between #k and #k+1: one of these was edited, or receipts were
//   removed or reordered", placed at the link that fails (C1).
// - Studio keeps receipting after any edit of its head table or trigger: both are put back before every append, so
//   no write fails and no untouched chain starts a new segment (C2, C3).
// - The list is the stored rows as they are now, so a receipt named after an edit to its own hash or id is listed
//   with the id and hash verify names (C4).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioReceipt, StudioReceiptVerification } from "@omega/studio-protocol";
import { openStudioSqlite } from "../store/sqlite.js";
import { receiptAuthorization, studioReceiptHash } from "./receipt-chain.js";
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
const TEMPLATE = "one of these was edited, or receipts were removed or reordered";
const between = (k: number) => `The receipt chain breaks between #${k} and #${k + 1}: ${TEMPLATE}`;

async function opened(file: string): Promise<StudioReceiptLog> {
  const log = await StudioReceiptLog.open(file, clock);
  logs.push(log);
  return log;
}

/** A fresh audit file holding receipts 1..length, and the log still open on it. */
async function seeded(tag: string, length: number): Promise<{ file: string; log: StudioReceiptLog; chain: StudioReceipt[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-receipt-unkeyed-"));
  dirs.push(dir);
  const file = path.join(dir, "studio-audit.sqlite");
  const log = await opened(file);
  const chain = [];
  for (let n = 1; n <= length; n += 1) chain.push(await log.append(draft(`${tag} write ${n}`)));
  expect((await log.verify()).ok).toBe(true);
  return { file, log, chain };
}

/** Runs one statement on the audit file through its own connection, as an editor would; returns the rows it changed. */
async function edit(file: string, statement: string, ...params: Array<string | number>): Promise<number> {
  const db = await openStudioSqlite(file);
  try { return Number(db.prepare(statement).run(...params).changes); } finally { db.close(); }
}

/** The receipt with `change` applied and its hash recomputed: the rewrite an unkeyed chain cannot attribute. */
function resealed(receipt: StudioReceipt, change: Partial<StudioReceipt>): StudioReceipt {
  const { hash: _old, ...body } = { ...receipt, ...change };
  return { ...body, hash: studioReceiptHash(body) };
}
const put = (file: string, receipt: StudioReceipt, seq = receipt.seq) =>
  edit(file, `UPDATE omega_audit_log SET authorization_json = ? WHERE ${SEQ} = ?`, JSON.stringify(receiptAuthorization(receipt)), seq);

const named = (check: StudioReceiptVerification) => check.breaks.filter((item) => item.scope === "receipt").map((item) => item.receiptId);
const chainBreaks = (check: StudioReceiptVerification) => check.breaks.filter((item) => item.scope === "chain")
  .map((item) => ({ segment: item.segment, afterSeq: item.afterSeq, seq: item.seq, receiptId: item.receiptId, message: item.message }));

describe("the audit trail as an unkeyed chain: tamper detection, never attribution, and Studio keeps receipting", () => {
  it("C1: one middle receipt rewritten consistently (2 of 5) is one break between #2 and #3 that names and blames neither, stopped or running",
    async () => {
      for (const restart of [true, false]) {
        const label = restart ? "while stopped" : "while running";
        const { file, log, chain } = await seeded(`c1-${restart}`, 5);
        if (restart) log.close();
        expect(await put(file, resealed(chain[1]!, { summary: "Approved nothing" })), label).toBe(1);
        const check = await (restart ? await opened(file) : log).verify();
        expect(check, label).toMatchObject({ ok: false, length: 5, segments: 1, break: { scope: "chain", afterSeq: 2, seq: 3, receiptId: null } });
        expect(chainBreaks(check), label).toEqual([{ segment: 1, afterSeq: 2, seq: 3, receiptId: null, message: between(2) }]);
        expect(named(check), `${label}: no receipt is named, not the forged #2 and not the genuine #3`).toEqual([]);
      }
    });

  it("C1: a lone break between #2 and #3 reads the same whichever side changed (A: #2 rewritten, B: #1 and #2 rewritten, C: #3 relinked)",
    async () => {
      const scenarios: Record<string, (chain: StudioReceipt[], file: string) => Promise<void>> = {
        A: async (chain, file) => { await put(file, resealed(chain[1]!, { summary: "forged 2" })); },
        B: async (chain, file) => {
          const first = resealed(chain[0]!, { summary: "forged 1" });
          await put(file, first);
          await put(file, resealed(chain[1]!, { summary: "forged 2", previousHash: first.hash }));
        },
        C: async (chain, file) => { await put(file, resealed(chain[2]!, { previousHash: `sha256:${"1".repeat(64)}` })); }
      };
      const seen: Record<string, unknown> = {};
      for (const [name, tamper] of Object.entries(scenarios)) {
        const { file, log, chain } = await seeded(`c1-${name}`, 5);
        log.close();
        await tamper(chain, file);
        seen[name] = chainBreaks(await (await opened(file)).verify()).concat();
      }
      const expected = [{ segment: 1, afterSeq: 2, seq: 3, receiptId: null, message: between(2) }];
      expect(seen).toEqual({ A: expected, B: expected, C: expected });
    });

  it("C1: a break at the start of the chain says so, and the next write's segment start records where the chain broke", async () => {
    const { file, log, chain } = await seeded("c1-start", 3);
    log.close();
    expect(await put(file, resealed(chain[0]!, { previousHash: `sha256:${"2".repeat(64)}` }))).toBe(1);
    const again = await opened(file);
    const check = await again.verify();
    expect(chainBreaks(check)).toEqual([{
      segment: 1, afterSeq: 0, seq: 1, receiptId: null, message: "The receipt chain breaks at its start: #1 was edited, or receipts were removed or reordered"
    }]);
    expect(await again.append(draft("after"))).toMatchObject({ seq: 4, segment: 2, previousHash: null, opens: { afterSeq: 0 } });
  });

  it("C4: a receipt's own hash field edited breaks the link after it too: the named receipt and the break between #2 and #3, never 'after #1'",
    async () => {
      for (const restart of [true, false]) {
        const { file, log, chain } = await seeded(`c4-link-${restart}`, 3);
        if (restart) log.close();
        expect(await edit(file, `UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.hash', ?)
          WHERE ${SEQ} = 2`, `sha256:${"0".repeat(64)}`)).toBe(1);
        const check = await (restart ? await opened(file) : log).verify();
        expect(named(check)).toEqual([chain[1]!.id]);
        expect(chainBreaks(check)).toEqual([{ segment: 1, afterSeq: 2, seq: 3, receiptId: null, message: between(2) }]);
      }
    });

  it("C4: after an edit to a receipt's own hash or id (stopped or running), the list carries the id and hash verify names, so the row can be marked",
    async () => {
      const zero = `sha256:${"0".repeat(64)}`;
      const cases = [
        { what: "hash changed (middle)", seq: 2, set: `json_set(authorization_json, '$.metadata.studioReceipt.hash', '${zero}')` },
        { what: "hash removed (middle)", seq: 2, set: "json_remove(authorization_json, '$.metadata.studioReceipt.hash')" },
        { what: "hash changed (newest)", seq: 3, set: `json_set(authorization_json, '$.metadata.studioReceipt.hash', '${zero}')` },
        {
          what: "id changed (middle)", seq: 2,
          set: "json_set(authorization_json, '$.metadata.studioReceipt.id', 'receipt_00000000-0000-4000-8000-000000000000')"
        }
      ];
      for (const { what, seq, set } of cases) {
        for (const restart of [true, false]) {
          const label = `${what} ${restart ? "while stopped" : "while running"}`;
          const { file, log } = await seeded(`c4-${seq}-${restart}`, 3);
          if (restart) log.close();
          expect(await edit(file, `UPDATE omega_audit_log SET authorization_json = ${set} WHERE ${SEQ} = ?`, seq), label).toBe(1);
          const current = restart ? await opened(file) : log;
          const check = await current.verify();
          const own = check.breaks.filter((item) => item.scope === "receipt");
          expect(own.length, label).toBe(1);
          const listed = (await current.list()).receipts
            .filter((receipt) => receipt.id === own[0]!.receiptId && (typeof receipt.hash === "string" ? receipt.hash : null) === own[0]!.receiptHash);
          expect(listed.length, `${label}: the listed receipt carries the named id and hash`).toBe(1);
        }
      }
    });

  it("C2: the head table dropped while omega dev runs, then a verify, then writes: every write is receipted in segment 2, the next continues it",
    async () => {
      const { file, log } = await seeded("c2", 3);
      await edit(file, "DROP TABLE studio_receipt_head");
      const first = await log.verify();
      expect(first).toMatchObject({ ok: false, break: { scope: "chain", afterSeq: 3, reason: "head_mismatch", receiptId: null } });
      const a = await log.append(draft("c2 after the verify"));
      expect(a).toMatchObject({ seq: 4, segment: 2, previousHash: null, opens: { afterSeq: 3, reason: "head_mismatch" } });
      const b = await log.append(draft("c2 next"));
      expect(b).toMatchObject({ seq: 5, segment: 2, previousHash: a.hash, opens: null });
      const check = await log.verify();
      expect(check).toMatchObject({ ok: false, length: 5, segments: 2 });
      expect(chainBreaks(check).map((item) => [item.segment, item.afterSeq]), "one break, in segment 1; segment 2 holds").toEqual([[1, 3]]);
      expect(named(check)).toEqual([]);
      expect((await log.list()).total).toBe(5);
    });

  it("C2: the head table or its trigger replaced with something core's insert cannot write, while omega dev runs: writes still get receipts",
    async () => {
      const replaced = [
        { what: "head table with other columns", statements: ["DROP TABLE studio_receipt_head", "CREATE TABLE studio_receipt_head (x TEXT)"] },
        {
          what: "a view in the head's place",
          statements: ["DROP TABLE studio_receipt_head", "CREATE VIEW studio_receipt_head AS SELECT 1 AS id, 0 AS height, NULL AS last_hash"]
        },
        { what: "the trigger replaced by one that refuses", statements: ["DROP TRIGGER studio_receipt_head_on_append",
          "CREATE TRIGGER studio_receipt_head_on_append AFTER INSERT ON omega_audit_log BEGIN SELECT RAISE(ABORT, 'refused'); END"] }
      ];
      for (const { what, statements } of replaced) {
        const { file, log } = await seeded(`c2-${what.length}`, 3);
        for (const statement of statements) await edit(file, statement);
        const a = await log.append(draft(`${what}: first write`));
        const b = await log.append(draft(`${what}: second write`));
        expect(b, what).toMatchObject({ segment: a.segment, seq: a.seq + 1, previousHash: a.hash });
        const check = await log.verify();
        expect(named(check), what).toEqual([]);
        expect(chainBreaks(check).length, `${what}: at most one break, before the new segment`).toBeLessThanOrEqual(1);
        expect((await log.list()).total, what).toBe(5);
      }
    });

  it("C3: the head trigger dropped while omega dev runs: the next write puts it back first, so verify stays ok and no segment starts", async () => {
    const { file, log, chain } = await seeded("c3", 3);
    await edit(file, "DROP TRIGGER studio_receipt_head_on_append");
    const a = await log.append(draft("c3 first"));
    expect(a).toMatchObject({ seq: 4, segment: 1, previousHash: chain[2]!.hash, opens: null });
    expect(await log.verify()).toMatchObject({ ok: true, length: 4, breaks: [], segments: 1 });
    const b = await log.append(draft("c3 second"));
    expect(b).toMatchObject({ seq: 5, segment: 1, previousHash: a.hash, opens: null });
    expect(await log.verify()).toMatchObject({ ok: true, length: 5, breaks: [], segments: 1 });
  });

  it("C6: a file with untouched rows and no head says the head was edited too, and the next write's segment start keeps that wording", async () => {
    const { file, log } = await seeded("c6", 3);
    log.close();
    await edit(file, "DROP TRIGGER studio_receipt_head_on_append");
    await edit(file, "DROP TABLE studio_receipt_head");
    const again = await opened(file);
    const headEdited = `${between(3)}, or the chain's stored head was edited`;
    expect(chainBreaks(await again.verify())).toEqual([{ segment: 1, afterSeq: 3, seq: 4, receiptId: null, message: headEdited }]);
    await again.append(draft("c6 next"));
    expect(chainBreaks(await again.verify())).toEqual([{ segment: 1, afterSeq: 3, seq: 4, receiptId: null, message: headEdited }]);
  });
});
