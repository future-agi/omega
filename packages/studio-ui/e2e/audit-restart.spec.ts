// W6: the audit trail when its file was edited behind omega dev's back (while it was stopped, the ordinary way a local
// file gets edited, or while it runs), in Chromium, Firefox and WebKit (Playwright 1.60.0) against the BUILT
// `omega dev`. Scripted (deterministic): `approval-pair` and `wait-answer` call no model. Every non-loopback request
// is aborted and recorded (there must be none), and so is every CSP violation and page error. One seeded project
// (an approval-pair run, both approved: receipts 1-3) is copied for each case. The fake detectors, re-scoped to an
// unkeyed chain (W6 decision of 2026-10-14): a receipt whose own record fails its hash is the one row the drawer
// marks, also after an edit to its own hash or id while omega dev runs (C4); a row removed, unreadable, stripped or
// rewritten with its hash recomputed (X1, X2, D2, C1, the newest deleted) is one chain-level banner "The receipt
// chain breaks between #k and #k+1: ..." that names neither side, marks no row and shows no receipt of that segment
// as checked; the first write after such a break starts segment 2 at a number no receipt ever had; and a dropped
// head table or trigger never stops receipting (C2, C3), nor does one replaced under its name in another case or a
// trigger of someone else's (V1). The drawer lists every stored row by its row id, so a receipt id copied onto
// another row hides neither (V3).

import { cpSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { e2eEngines, launchEngine, REPO, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

interface Listed { readonly id: string; readonly seq: number; readonly segment?: number; readonly runId: string | null; readonly action: string }
interface Drawer {
  readonly status: {
    readonly ok: string | undefined; readonly scope: string | undefined; readonly seq: string | undefined; readonly afterSeq: string | undefined;
    readonly receiptId: string | undefined; readonly text: string;
  };
  readonly rows: ReadonlyArray<{
    readonly id: string; readonly rowId: string; readonly seq: string; readonly segment: string; readonly broken: string; readonly check: string;
    readonly note: string;
  }>;
}

const SEQ = "json_extract(authorization_json, '$.metadata.studioReceipt.seq')";
/** A chain-level banner: where the link fails, never which side; one the stored head shows may be the head's edit. */
const banner = (afterSeq: number, head = false) =>
  `The run record breaks between #${afterSeq} and #${afterSeq + 1}: one of these was edited, or entries were removed or reordered${
    head ? ", or the record's stored head was edited" : ""}`;
/** The built receipt chain, to rewrite a receipt with its hash recomputed as someone editing the file could. */
type Chain = { receiptAuthorization(receipt: object): object; studioReceiptHash(body: object): string };
const builtChain = (): Promise<Chain> =>
  import(pathToFileURL(path.join(REPO, "packages", "studio", "dist", "receipts", "receipt-chain.js")).href) as Promise<Chain>;

async function stop(dev: DevServer | undefined): Promise<void> {
  if (dev === undefined || dev.child.exitCode !== null || dev.child.signalCode !== null) return;
  dev.child.kill("SIGTERM");
  const forced = setTimeout(() => dev.child.kill("SIGKILL"), 10_000);
  await dev.exited;
  clearTimeout(forced);
}

describe.each(e2eEngines())("W6 audit trail on an audit file edited behind omega dev's back, in %s (built omega dev; scripted)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let browser: Browser;
  let runId: string;
  let chain: Listed[];
  /** This block's own omega dev processes: afterAll kills them before it awaits anything (a late hook never kills another block's). */
  const mine = new Set<DevServer>();
  let copies = 0;

  async function dev(project: string): Promise<DevServer> {
    const started = await startDev(project, ws.env);
    mine.add(started);
    return started;
  }

  beforeAll(async () => {
    ws = await workspace(`audit-restart-${engine}`);
    browser = await launchEngine(engine, ws.env);
    const seeding = await dev(ws.project);
    runId = (await seeding.api<{ id: string }>("/studio/v1/runs", { entry: "approval-pair", input: { order: "A-5" } })).id;
    const { interrupts } = await seeding.api<{ interrupts: Array<{ id: string }> }>(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
    for (const item of interrupts) await seeding.api(`/studio/v1/interrupts/${encodeURIComponent(item.id)}/resolve`, { decision: "approve" });
    chain = (await seeding.api<{ receipts: Listed[] }>("/studio/v1/receipts")).receipts.slice().reverse();
    expect(chain.map((receipt) => [receipt.seq, receipt.runId])).toEqual([[1, runId], [2, runId], [3, runId]]);
    await stop(seeding);
  }, 120_000);

  afterAll(async () => {
    for (const started of mine) started.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  /** A fresh copy of the seeded (stopped) project. */
  function copy(): string {
    copies += 1;
    const target = path.join(ws.dir, `case-${copies}`);
    cpSync(ws.project, target, { recursive: true, verbatimSymlinks: true });
    return target;
  }

  /** Runs one statement on a project's audit file through its own connection, as an editor would. */
  function edit(project: string, statement: string, ...params: Array<string | number>): number {
    const db = new DatabaseSync(path.join(project, ".omega", "studio", "studio-audit.sqlite"), { timeout: 5_000 });
    try { return Number(db.prepare(statement).run(...params).changes); } finally { db.close(); }
  }

  /** Opens `entry`'s run in a fresh context and reads its audit trail drawer. */
  async function drawer(server: DevServer, entry: string, run: string): Promise<Drawer> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(server.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    await page.evaluate(([id, name]) => { window.location.hash = `#/e/${name}?run=${encodeURIComponent(id!)}`; }, [run, entry]);
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${run}"] ${S.turnMenu}`);
    await turnAction(page, "record");
    await page.waitForSelector(S.chainStatus);
    const status = await page.locator(S.chainStatus).evaluate((element) => {
      const data = (element as HTMLElement).dataset;
      return { ok: data.ok, scope: data.scope, seq: data.seq, afterSeq: data.afterSeq, receiptId: data.receiptId, text: element.textContent ?? "" };
    });
    const rows = await page.locator(S.receipt).evaluateAll((elements) => elements.map((element) => {
      const data = (element as HTMLElement).dataset;
      const note = element.querySelector('[data-testid="receipt-segment"]')?.textContent ?? "";
      return {
        id: data.receiptId ?? "", rowId: data.rowId ?? "", seq: data.seq ?? "", segment: data.segment ?? "", broken: data.broken ?? "",
        check: data.check ?? "", note
      };
    }));
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
    return { status, rows };
  }

  const marked = (seen: Drawer) => seen.rows.filter((row) => row.broken === "true").map((row) => row.id);
  const named = (check: { breaks?: Array<{ scope: string; receiptId: string | null }> }) =>
    (check.breaks ?? []).filter((item) => item.scope === "receipt").map((item) => item.receiptId);

  /**
   * After a chain-level break: one banner between #afterSeq and the next, no receipt named, nothing marked, and no
   * receipt shown as checked in either run's drawer (the chain does not verify again).
   */
  async function expectChainBreak(
    server: DevServer, afterSeq: number, tamperedRows: readonly string[], next?: { id: string; seq: number }, head = false
  ) {
    const check = await server.api<{ ok: boolean; break: Record<string, unknown>; breaks?: Array<{ scope: string; receiptId: string | null }> }>(
      "/studio/v1/receipts/verify", {});
    expect.soft(check).toMatchObject({ ok: false, break: { scope: "chain", afterSeq, receiptId: null } });
    expect.soft((check.breaks ?? []).filter((item) => item.scope === "chain").length, "one chain-level break").toBe(1);
    expect.soft(named(check), "no receipt named").toEqual([]);
    const onTampered = await drawer(server, "approval-pair", runId);
    expect.soft(onTampered.status).toMatchObject({ ok: "false", scope: "chain", afterSeq: String(afterSeq), receiptId: "" });
    expect.soft(onTampered.status.text).toContain(banner(afterSeq, head));
    expect.soft(onTampered.rows.map((row) => row.id), "the tampered run's rows").toEqual(tamperedRows);
    expect(marked(onTampered), "the tampered run's rows marked broken").toEqual([]);
    expect.soft(onTampered.rows.map((row) => row.check), "no receipt is shown as checked")
      .toEqual(tamperedRows.map(() => "unchecked"));
    if (next === undefined) return;
    const onNext = await drawer(server, "wait-answer", next.id);
    expect.soft(onNext.status.text).toContain(banner(afterSeq, head));
    expect.soft(onNext.rows.map((row) => [row.seq, row.segment, row.check]), "the new run's rows").toEqual([[String(next.seq), "2", "unchecked"]]);
    expect.soft(onNext.rows[0]?.note ?? "", "the new segment is labelled").toContain("segment 2");
    expect(marked(onNext), "the new run's rows marked broken").toEqual([]);
  }

  /** Starts a wait-answer run; its one receipt must open segment 2 at seq 4. */
  async function nextRun(server: DevServer): Promise<{ id: string; seq: number }> {
    const next = await server.api<{ id: string; status: string }>("/studio/v1/runs", { entry: "wait-answer", input: {} });
    expect(next.status).toBe("waiting");
    const listed = await server.api<{ receipts: Listed[] }>("/studio/v1/receipts");
    const mineNow = listed.receipts.filter((receipt) => receipt.runId === next.id).map((receipt) => [receipt.seq, receipt.segment, receipt.action]);
    expect.soft(mineNow, "the new run's receipts").toEqual([[4, 2, "run.start"]]);
    const seqs = listed.receipts.map((receipt) => receipt.seq);
    expect.soft(new Set(seqs).size, `no seq listed twice (${seqs.join(",")})`).toBe(seqs.length);
    return { id: next.id, seq: 4 };
  }

  it("D1: a receipt's own seq field changed (2 to 7) while stopped: verify names it by its own hash, and it is the one row marked (fake detector)",
    async () => {
      const project = copy();
      const target = chain[1]!;
      expect(edit(project,
        `UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.seq', 7) WHERE ${SEQ} = 2`)).toBe(1);
      const server = await dev(project);
      try {
        const check = await server.api<{ breaks?: unknown[] }>("/studio/v1/receipts/verify", {});
        expect(check).toMatchObject({ ok: false, length: 3, break: { scope: "receipt", seq: 2, receiptId: target.id, reason: "hash_mismatch" } });
        expect(check.breaks?.length, "one break").toBe(1);
        const seen = await drawer(server, "approval-pair", runId);
        expect(seen.status).toMatchObject({ ok: "false", scope: "receipt", seq: "2", receiptId: target.id });
        expect(seen.status.text).toContain("Chain broken at entry 2");
        expect(seen.rows.find((row) => row.id === target.id)?.seq).toBe("7");
        expect(marked(seen), "the rows marked broken").toEqual([target.id]);
        expect(seen.rows.map((row) => row.check), "the others are not shown as checked").toEqual(["unchecked", "broken", "unchecked"]);
      } finally { await stop(server); }
    }, 120_000);

  it("D2: the newest receipt stripped from its row while stopped, then a new run: one banner between #2 and #3, nothing marked, segment 2 at 4 (fake detector)",
    async () => {
      const project = copy();
      expect(edit(project,
        `UPDATE omega_audit_log SET authorization_json = json_remove(authorization_json, '$.metadata.studioReceipt') WHERE ${SEQ} = 3`)).toBe(1);
      const server = await dev(project);
      try {
        const next = await nextRun(server);
        expect.soft((await server.api<{ total: number }>("/studio/v1/receipts")).total, "total counts every stored row").toBe(4);
        await expectChainBreak(server, 2, [chain[1]!.id, chain[0]!.id], next);
      } finally { await stop(server); }
    }, 120_000);

  it("X1: the middle receipt deleted while stopped, then a new run: seqs 4,3,1, one banner between #1 and #2, nothing marked, segment 2 (fake detector)",
    async () => {
      const project = copy();
      expect(edit(project, `DELETE FROM omega_audit_log WHERE ${SEQ} = 2`)).toBe(1);
      const server = await dev(project);
      try {
        const next = await nextRun(server);
        expect((await server.api<{ receipts: Listed[] }>("/studio/v1/receipts")).receipts.map((receipt) => receipt.seq)).toEqual([4, 3, 1]);
        await expectChainBreak(server, 1, [chain[2]!.id, chain[0]!.id], next);
      } finally { await stop(server); }
    }, 120_000);

  it("X2: the middle receipt deleted while omega dev runs, then a new run: one banner between #1 and #2, nothing marked, segment 2 (fake detector)",
    async () => {
      const project = copy();
      const server = await dev(project);
      try {
        expect((await server.api<{ receipts: Listed[] }>("/studio/v1/receipts")).receipts.length).toBe(3);
        expect(edit(project, `DELETE FROM omega_audit_log WHERE ${SEQ} = 2`)).toBe(1);
        const next = await nextRun(server);
        // The list is the stored rows: the deleted receipt is gone from it, as after a restart.
        await expectChainBreak(server, 1, [chain[2]!.id, chain[0]!.id], next);
      } finally { await stop(server); }
    }, 120_000);

  it("the newest receipt deleted while stopped: the stored head catches it before any write; the next run starts segment 2 (fake detector)",
    async () => {
      const project = copy();
      expect(edit(project, `DELETE FROM omega_audit_log WHERE ${SEQ} = 3`)).toBe(1);
      const server = await dev(project);
      try {
        expect(await server.api("/studio/v1/receipts/verify", {})).toMatchObject({
          ok: false, length: 2, break: { scope: "chain", afterSeq: 2, receiptId: null, reason: "head_mismatch" }
        });
        await expectChainBreak(server, 2, [chain[1]!.id, chain[0]!.id], undefined, true);
        const next = await nextRun(server);
        await expectChainBreak(server, 2, [chain[1]!.id, chain[0]!.id], next, true);
      } finally { await stop(server); }
    }, 120_000);

  it("C1: the middle receipt rewritten with its hash recomputed while stopped: one banner between #2 and #3 naming neither, nothing marked or checked",
    async () => {
      const project = copy();
      const { receiptAuthorization, studioReceiptHash } = await builtChain();
      const db = new DatabaseSync(path.join(project, ".omega", "studio", "studio-audit.sqlite"), { timeout: 5_000 });
      try {
        const row = db.prepare(`SELECT authorization_json FROM omega_audit_log WHERE ${SEQ} = 2`).get() as { authorization_json: string };
        const { hash: _old, ...body } = { ...JSON.parse(row.authorization_json).metadata.studioReceipt, summary: "Approved nothing" };
        const forged = receiptAuthorization({ ...body, hash: studioReceiptHash(body) });
        expect(Number(db.prepare(`UPDATE omega_audit_log SET authorization_json = ? WHERE ${SEQ} = 2`).run(JSON.stringify(forged)).changes)).toBe(1);
      } finally { db.close(); }
      const server = await dev(project);
      try {
        const check = await server.api<{ breaks: Array<{ scope: string; receiptId: string | null }> }>("/studio/v1/receipts/verify", {});
        expect(check).toMatchObject({ ok: false, length: 3, break: { scope: "chain", afterSeq: 2, seq: 3, receiptId: null } });
        expect(named(check), "neither the forged #2 nor the genuine #3 is named").toEqual([]);
        const seen = await drawer(server, "approval-pair", runId);
        expect(seen.status).toMatchObject({ ok: "false", scope: "chain", afterSeq: "2", receiptId: "" });
        expect(seen.status.text).toContain(banner(2));
        expect(seen.status.text, "no definite blame").not.toMatch(/after #2|Chain broken at entry/);
        expect(marked(seen), "the rows marked broken").toEqual([]);
        expect(seen.rows.map((row) => [row.seq, row.check]), "no receipt on either side of the break is checked")
          .toEqual([["3", "unchecked"], ["2", "unchecked"], ["1", "unchecked"]]);
      } finally { await stop(server); }
    }, 120_000);

  it("C4: a receipt's own hash field, then its id, edited while omega dev runs: verify names it and it is the row the drawer marks", async () => {
    const project = copy();
    const server = await dev(project);
    try {
      const zero = `sha256:${"0".repeat(64)}`;
      const forgedId = "receipt_00000000-0000-4000-8000-000000000000";
      // omega dev has read the file before the edits (as it has whenever someone uses it).
      expect((await server.api<{ receipts: Listed[] }>("/studio/v1/receipts")).receipts.length).toBe(3);
      for (const [what, field, value] of [["hash", "hash", zero], ["id", "id", forgedId]] as const) {
        expect(edit(project, `UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.${field}', ?)
          WHERE ${SEQ} = 2`, value), what).toBe(1);
        const id = what === "id" ? forgedId : chain[1]!.id;
        const check = await server.api<{ breaks: Array<{ scope: string; receiptId: string | null }> }>("/studio/v1/receipts/verify", {});
        expect(named(check), what).toEqual([id]);
        const seen = await drawer(server, "approval-pair", runId);
        expect.soft(seen.status.text, what).toContain("Chain broken at entry 2");
        expect(marked(seen), `${what}: the row marked broken`).toEqual([id]);
        expect.soft(seen.rows.map((row) => row.check), `${what}: the one row marked, the others not shown as checked`)
          .toEqual(["unchecked", "broken", "unchecked"]);
      }
    } finally { await stop(server); }
  }, 120_000);

  it("C2: the head table dropped while omega dev runs, the audit trail opened (a verify), then two runs: both answer and are receipted in segment 2",
    async () => {
      const project = copy();
      const server = await dev(project);
      try {
        edit(project, "DROP TABLE studio_receipt_head");
        const before = await drawer(server, "approval-pair", runId);
        expect(before.status).toMatchObject({ ok: "false", scope: "chain", afterSeq: "3" });
        expect.soft(before.status.text).toContain(banner(3, true));
        const next = await nextRun(server);
        const again = await server.api<{ id: string; status: string }>("/studio/v1/runs", { entry: "wait-answer", input: {} });
        expect(again.status).toBe("waiting");
        const listed = await server.api<{ receipts: Listed[]; total: number }>("/studio/v1/receipts");
        expect(listed.receipts.filter((receipt) => receipt.runId === again.id).map((receipt) => [receipt.seq, receipt.segment])).toEqual([[5, 2]]);
        expect(listed.total).toBe(5);
        await expectChainBreak(server, 3, [chain[2]!.id, chain[1]!.id, chain[0]!.id], next, true);
      } finally { await stop(server); }
    }, 120_000);

  it("C3: the head trigger dropped while omega dev runs, then two runs: the trigger is put back first, so the chain verifies in one segment",
    async () => {
      const project = copy();
      const server = await dev(project);
      try {
        edit(project, "DROP TRIGGER studio_receipt_head_on_append");
        for (const seq of [4, 5]) {
          const run = await server.api<{ id: string; status: string }>("/studio/v1/runs", { entry: "wait-answer", input: {} });
          expect(run.status).toBe("waiting");
          const listed = await server.api<{ receipts: Listed[] }>("/studio/v1/receipts");
          expect(listed.receipts.filter((receipt) => receipt.runId === run.id).map((receipt) => [receipt.seq, receipt.segment])).toEqual([[seq, 1]]);
          expect(await server.api("/studio/v1/receipts/verify", {})).toMatchObject({ ok: true, length: seq, breaks: [], segments: 1 });
        }
        const seen = await drawer(server, "approval-pair", runId);
        expect(seen.status).toMatchObject({ ok: "true" });
        expect(seen.rows.map((row) => row.check)).toEqual(["checked", "checked", "checked"]);
      } finally { await stop(server); }
    }, 120_000);

  it("V1: the head trigger replaced while running by one named in another case that refuses inserts, then the head by a view named in another " +
    "case while stopped: every write is receipted",
    async () => {
      const project = copy();
      const waiting = async (server: DevServer) => (await server.api<{ id: string; status: string }>("/studio/v1/runs", { entry: "wait-answer", input: {} }));
      const placed = async (server: DevServer, run: string) => (await server.api<{ receipts: Listed[] }>("/studio/v1/receipts")).receipts
        .filter((receipt) => receipt.runId === run).map((receipt) => [receipt.seq, receipt.segment]);
      let server = await dev(project);
      try {
        edit(project, "DROP TRIGGER studio_receipt_head_on_append");
        edit(project, "CREATE TRIGGER STUDIO_RECEIPT_HEAD_ON_APPEND AFTER INSERT ON omega_audit_log BEGIN SELECT RAISE(ABORT, 'refused'); END");
        const run = await waiting(server);
        expect(await placed(server, run.id), "receipted, the chain going on").toEqual([[4, 1]]);
        expect(await server.api("/studio/v1/receipts/verify", {})).toMatchObject({ ok: true, length: 4, breaks: [], segments: 1 });
        const seen = await drawer(server, "approval-pair", runId);
        expect(seen.status).toMatchObject({ ok: "true" });
      } finally { await stop(server); }
      edit(project, "DROP TABLE studio_receipt_head");
      edit(project, "CREATE VIEW STUDIO_RECEIPT_HEAD AS SELECT 1 AS id, 0 AS height, NULL AS last_hash");
      server = await dev(project);
      try {
        const run = await waiting(server);
        expect(await placed(server, run.id), "receipted in a new segment: the head was replaced").toEqual([[5, 2]]);
        expect(await server.api("/studio/v1/receipts/verify", {})).toMatchObject({
          ok: false, length: 5, segments: 2, break: { scope: "chain", afterSeq: 4, reason: "head_mismatch", receiptId: null }
        });
      } finally { await stop(server); }
    }, 120_000);

  it("V3: receipt 2's id set to receipt 3's while omega dev runs: the drawer lists all three rows, each by its own row id, and marks none", async () => {
    const project = copy();
    const server = await dev(project);
    try {
      expect((await server.api<{ receipts: Listed[] }>("/studio/v1/receipts")).receipts.length).toBe(3);
      expect(edit(project, `UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.id', ?)
        WHERE ${SEQ} = 2`, chain[2]!.id)).toBe(1);
      const check = await server.api<{ breaks: Array<{ scope: string; receiptId: string | null }> }>("/studio/v1/receipts/verify", {});
      expect(check).toMatchObject({ ok: false, break: { scope: "chain", receiptId: null } });
      expect(named(check), "a duplicated id names no receipt").toEqual([]);
      const seen = await drawer(server, "approval-pair", runId);
      expect(seen.rows.map((row) => [row.seq, row.id]), "the genuine #3 is listed").toEqual([["3", chain[2]!.id], ["2", chain[2]!.id], ["1", chain[0]!.id]]);
      expect(new Set(seen.rows.map((row) => row.rowId)).size, "three distinct row ids").toBe(3);
      expect(seen.rows.every((row) => row.rowId !== "")).toBe(true);
      expect(marked(seen)).toEqual([]);
      expect(seen.rows.map((row) => row.check)).toEqual(["unchecked", "unchecked", "unchecked"]);
    } finally { await stop(server); }
  }, 120_000);
});
