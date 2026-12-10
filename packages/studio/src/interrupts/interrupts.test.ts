// Interrupts, decisions, receipts and live breakpoints through the real /studio/v1 routes, in process, on a
// file-backed dev store, with the Studio fixture's `approval-pair` and `wait-answer` entries. Scripted
// (deterministic): neither entry calls a model; settle_order is a fixture tool. The fake detectors: two
// concurrent decisions on one interrupt give exactly one winner whose receipt id is in the loser's 409, and
// changing one stored receipt row (the receipt it carries, or any field of its audit record, in the middle of the
// chain or the newest) makes verify fail at exactly that receipt, and still after a restart.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withStudioToken, type StudioErrorBody, type StudioInterrupt, type StudioInterruptList, type StudioInterruptResolved, type StudioReceiptList } from "@omega/studio-protocol";
import { app as pairApp, workflow as pair } from "../../fixtures/studio-fixture/entries/approval-pair.js";
import { app as waitApp, workflow as waitAnswer } from "../../fixtures/studio-fixture/entries/wait-answer.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { openStudioSqlite } from "../store/sqlite.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioAuditLocation } from "./controls.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const entry = (id: string, definition: typeof pair, app: typeof pairApp) => ({
  id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
  body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
});
const project: StudioProject = {
  name: "w6-unit", root: process.cwd(), source: "manifest", secretValues: [],
  entries: [entry("approval-pair", pair, pairApp), entry("wait-answer", waitAnswer, waitApp)]
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface Opened { readonly server: StudioServerHandle; close(): Promise<void> }

/** Studio on the dev store at `store` (a restart opens it again); `close` runs once. */
async function open(store: string): Promise<Opened> {
  const devStore = await StudioDevStore.open({ location: store });
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  let closed = false;
  return { server, close: async () => { if (closed) return; closed = true; await server.close(); devStore.close(); } };
}

async function start(): Promise<Opened & { store: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-w6-"));
  const store = path.join(dir, "studio.sqlite");
  const opened = await open(store);
  cleanups.push(async () => { await opened.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...opened, store };
}

/** Rewrites one receipt's stored audit row with the SQL expression `edit`; the returned function puts the row back. */
async function editReceiptRow(store: string, receiptId: string, edit: string): Promise<() => Promise<void>> {
  const db = await openStudioSqlite(studioAuditLocation(store));
  try {
    const row = db.prepare("SELECT entry_id, authorization_json FROM omega_audit_log WHERE json_extract(authorization_json, '$.authorizationId') = ?")
      .get(receiptId) as { entry_id: string; authorization_json: string };
    expect(Number(db.prepare(`UPDATE omega_audit_log SET authorization_json = ${edit} WHERE entry_id = ?`).run(row.entry_id).changes)).toBe(1);
    return async () => {
      const again = await openStudioSqlite(studioAuditLocation(store));
      try { again.prepare("UPDATE omega_audit_log SET authorization_json = ? WHERE entry_id = ?").run(row.authorization_json, row.entry_id); }
      finally { again.close(); }
    };
  } finally { db.close(); }
}

/** One run of approval-pair with both decisions approved: three receipts, oldest first. */
async function approvedChain(server: StudioServerHandle): Promise<StudioReceiptList["receipts"]> {
  const { runId, interrupts } = await waitingRun(server, "approval-pair");
  await approvePair(server, runId, interrupts);
  const chain = (await call<StudioReceiptList>(server, "GET", "/studio/v1/receipts")).body.receipts.slice().reverse();
  expect(chain.map((receipt) => receipt.seq)).toEqual([1, 2, 3]);
  expect((await call(server, "POST", "/studio/v1/receipts/verify")).body).toMatchObject({ ok: true, length: 3 });
  return chain;
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, headers: response.headers, body: await response.json() as T };
}

async function waitingRun(server: StudioServerHandle, entryId: string): Promise<{ runId: string; interrupts: StudioInterrupt[] }> {
  const run = await call(server, "POST", "/studio/v1/runs", { entry: entryId, input: { order: "A-1" } });
  expect(run.status).toBe(200);
  expect(run.body.status).toBe("waiting");
  const list = await call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(run.body.id)}`);
  return { runId: run.body.id, interrupts: list.body.interrupts };
}

async function approvePair(server: StudioServerHandle, runId: string, interrupts: StudioInterrupt[]): Promise<void> {
  expect((await resolve(server, interrupts[0]!.id, { decision: "approve" })).status).toBe(200);
  const pending = await call<StudioInterruptList>(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
  expect(pending.body.interrupts).toMatchObject([{ nodeId: interrupts[1]!.nodeId, status: "pending" }]);
  expect((await resolve(server, pending.body.interrupts[0]!.id, { decision: "approve" })).status).toBe(200);
}

const resolve = <T = StudioInterruptResolved>(server: StudioServerHandle, id: string, body: unknown, headers: Record<string, string> = {}) =>
  call<T>(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, body, headers);

describe("interrupts, decisions and receipts (scripted, deterministic: no model)", () => {
  it("approval-pair waits on two decisions; each resolves on its own; a reject needs a reason and fails the run with it", async () => {
    const { server } = await start();
    const { runId, interrupts } = await waitingRun(server, "approval-pair");
    expect(interrupts.map((item) => [item.kind, item.nodeId, item.status]).sort()).toEqual([
      ["approval", "discount", "pending"], ["approval", "refund", "pending"]
    ]);
    expect((await call(server, "GET", "/studio/v1/interrupts")).body.pending).toBe(2);
    const refund = interrupts.find((item) => item.nodeId === "refund")!;
    const discount = interrupts.find((item) => item.nodeId === "discount")!;
    const approved = await resolve(server, refund.id, { decision: "approve", reason: "Checked the order" });
    expect(approved.status).toBe(200);
    expect(approved.headers.get("studio-receipt-id")).toBe(approved.body.receipt.id);
    expect(approved.body.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "approve", reason: "Checked the order" } });
    expect(approved.body.run).toMatchObject({ id: runId, status: "waiting" });
    const left = await call(server, "GET", "/studio/v1/interrupts");
    expect(left.body.interrupts).toMatchObject([{ nodeId: "discount", status: "pending" }]);
    expect(left.body.pending).toBe(1);
    const currentDiscount = left.body.interrupts[0] as StudioInterrupt;
    expect(currentDiscount.id).not.toBe(discount.id);
    const stale = await resolve<StudioErrorBody>(server, discount.id, { decision: "approve" });
    expect(stale.status).toBe(409);
    expect(stale.headers.get("studio-receipt-id")).toBeNull();
    const refused = await resolve<StudioErrorBody>(server, currentDiscount.id, { decision: "reject" });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "invalid_decision", details: { field: "reason" } });
    const rejected = await resolve(server, currentDiscount.id, { decision: "reject", reason: "Discount is too high" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.run.status).toBe("failed");
    // A rejected required approval fails the run at the gate itself: settle never runs.
    const gate = rejected.body.run.steps.filter((step: { nodeId: string }) => step.nodeId === "discount").at(-1);
    expect(JSON.stringify(gate)).toContain("Approval discount was rejected: Discount is too high");
    expect(rejected.body.run.steps.some((step: { nodeId: string }) => step.nodeId === "settle")).toBe(false);
    expect((await call(server, "GET", "/studio/v1/interrupts")).body.pending).toBe(0);
    const receipts = (await call<StudioReceiptList>(server, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`)).body.receipts;
    expect(receipts.map((receipt) => receipt.action)).toEqual(["interrupt.resolve", "interrupt.resolve", "run.start"]);
    expect(receipts[0]!.detail).toMatchObject({ decision: "reject", reason: "Discount is too high" });
    expect((await call(server, "POST", "/studio/v1/receipts/verify")).body).toMatchObject({ ok: true, length: 3, break: null });
  });

  it("two concurrent decisions on one interrupt: one 200, one 409 naming the winner's receipt (fake detector)", async () => {
    const { server } = await start();
    const { interrupts } = await waitingRun(server, "approval-pair");
    const refund = interrupts.find((item) => item.nodeId === "refund")!;
    const [first, second] = await Promise.all([
      resolve(server, refund.id, { decision: "approve", reason: "first" }), resolve(server, refund.id, { decision: "reject", reason: "second" })
    ]);
    const winner = [first, second].find((item) => item.status === 200)!;
    const loser = [first, second].find((item) => item.status === 409)!;
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect((loser.body as any).error.code).toBe("interrupt_already_resolved");
    expect((loser.body as any).error.details.receiptId).toBe(winner.body.receipt.id);
    const forInterrupt = await call<StudioReceiptList>(server, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(refund.id)}`);
    expect(forInterrupt.body.receipts.map((receipt) => receipt.id)).toEqual([winner.body.receipt.id]);
  });

  it("replaying an Idempotency-Key answers with the same receipt and decides once; another body with it is 422", async () => {
    const { server } = await start();
    const { interrupts } = await waitingRun(server, "approval-pair");
    const refund = interrupts.find((item) => item.nodeId === "refund")!;
    const key = { "idempotency-key": "w6-unit-replay" };
    const first = await resolve(server, refund.id, { decision: "approve" }, key);
    const replay = await resolve(server, refund.id, { decision: "approve" }, key);
    expect([first.status, replay.status]).toEqual([200, 200]);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.body.receipt.id).toBe(first.body.receipt.id);
    expect(replay.headers.get("studio-receipt-id")).toBe(first.body.receipt.id);
    expect((await resolve(server, refund.id, { decision: "reject", reason: "x" }, key)).status).toBe(422);
    const forInterrupt = await call<StudioReceiptList>(server, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(refund.id)}`);
    expect(forInterrupt.body.receipts).toHaveLength(1);
  });

  it("wait-answer: an answer that breaks the schema is 422 with each path; a valid one continues the run", async () => {
    const { server } = await start();
    const { runId, interrupts } = await waitingRun(server, "wait-answer");
    expect(interrupts).toHaveLength(1);
    const plan = interrupts[0]!;
    expect(plan).toMatchObject({ kind: "wait", nodeId: "plan", key: "plan-change", decisions: ["answer"] });
    expect(plan.answerSchema).toMatchObject({ required: ["plan", "seats"] });
    const bad = await resolve(server, plan.id, { decision: "answer", answer: { plan: "gold", seats: 0 } });
    expect(bad.status).toBe(422);
    expect((bad.body as any).error.code).toBe("invalid_answer");
    expect((bad.body as any).error.details.problems.map((problem: { path: string }) => problem.path).sort()).toEqual(["$.plan", "$.seats"]);
    const good = await resolve(server, plan.id, { decision: "answer", answer: { plan: "pro", seats: 3 } });
    expect(good.status).toBe(200);
    expect(good.body.run).toMatchObject({ id: runId, status: "succeeded" });
    expect(JSON.stringify(good.body.run.output)).toContain("\"plan\":\"pro\"");
  });

  it.each(["before", "after"] as const)("PUT breakpoints: %s final pauses and Continue finishes", async (when) => {
    const { server } = await start();
    const { runId, interrupts } = await waitingRun(server, "wait-answer");
    const entry = await call(server, "PUT", `/studio/v1/runs/${encodeURIComponent(runId)}/breakpoints`, { before: ["input"] });
    expect(entry.status).toBe(200);
    expect(entry.body).toMatchObject({ runId, breakpoints: { before: ["input"], after: [] } });
    const refused = await call(server, "PUT", `/studio/v1/runs/${encodeURIComponent(runId)}/breakpoints`, { after: ["missing"] });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "breakpoint_unknown_node", details: { nodeId: "missing" } });
    const set = await call(server, "PUT", `/studio/v1/runs/${encodeURIComponent(runId)}/breakpoints`, { [when]: ["final"] });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ runId, breakpoints: { before: [], after: [], [when]: ["final"] } });
    expect(set.headers.get("studio-receipt-id")).toMatch(/^receipt_/);
    const answered = await resolve(server, interrupts[0]!.id, { decision: "answer", answer: { plan: "team", seats: 5 } });
    expect(answered.body.run).toMatchObject({ id: runId, status: "paused" });
    const paused = (await call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts as StudioInterrupt[];
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ kind: "breakpoint", nodeId: "final", reason: `Paused ${when} final.`, decisions: ["continue"],
      breakpoint: { [when]: ["final"], nextNodeIds: when === "before" ? ["final"] : [] } });
    const continued = await resolve(server, paused[0]!.id, { decision: "continue" });
    expect(continued.body.run).toMatchObject({ id: runId, status: "succeeded" });
  });

  it("a keyed write without its own key handling (PUT breakpoints) replays its first answer and receipt; another body is 422", async () => {
    const { server } = await start();
    const { runId } = await waitingRun(server, "wait-answer");
    const route = `/studio/v1/runs/${encodeURIComponent(runId)}/breakpoints`;
    const key = { "idempotency-key": "w6-unit-put-breakpoints" };
    const first = await call(server, "PUT", route, { before: ["final"] }, key);
    const replay = await call(server, "PUT", route, { before: ["final"] }, key);
    expect([first.status, replay.status]).toEqual([200, 200]);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.headers.get("studio-receipt-id")).toBe(first.headers.get("studio-receipt-id"));
    expect(replay.body).toEqual(first.body);
    const receipts = (await call<StudioReceiptList>(server, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`)).body.receipts;
    expect(receipts.filter((receipt) => receipt.action === "breakpoints.set").map((receipt) => receipt.id)).toEqual([first.headers.get("studio-receipt-id")]);
    const other = await call(server, "PUT", route, { before: [] }, key);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe("idempotency_conflict");
  });

  it("a pause continued through the run's own route before anyone looked is still one interrupt, resolved by that receipt", async () => {
    const { server } = await start();
    const started = await call(server, "POST", "/studio/v1/runs", { entry: "wait-answer", input: {}, breakpoints: { after: ["input"] } },
      { prefer: "respond-async" });
    const runId = started.body.id as string;
    for (let tries = 0; (await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`)).body.status !== "paused"; tries += 1) {
      expect(tries).toBeLessThan(200);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const continued = await call(server, "POST", `/studio/v1/runs/${encodeURIComponent(runId)}/continue`, {});
    expect(continued.body.status).toBe("waiting");
    const all = (await call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}&status=all`)).body.interrupts as StudioInterrupt[];
    expect(all.map((item) => [item.kind, item.status])).toEqual([["breakpoint", "resolved"], ["wait", "pending"]]);
    expect(all[0]!.resolution).toMatchObject({ decision: "continue", receiptId: continued.headers.get("studio-receipt-id") });
  });

  it("changing one stored receipt row makes verify fail at exactly that receipt (fake detector)", async () => {
    const { server, store } = await start();
    const { runId, interrupts } = await waitingRun(server, "approval-pair");
    await approvePair(server, runId, interrupts);
    const chain = (await call<StudioReceiptList>(server, "GET", "/studio/v1/receipts")).body.receipts.slice().reverse();
    expect(chain.map((receipt) => receipt.seq)).toEqual([1, 2, 3]);
    expect((await call(server, "POST", "/studio/v1/receipts/verify")).body.ok).toBe(true);
    const target = chain[1]!;
    const db = await openStudioSqlite(studioAuditLocation(store));
    try {
      const changed = db.prepare(`UPDATE omega_audit_log SET authorization_json = json_set(authorization_json, '$.metadata.studioReceipt.summary', ?)
        WHERE json_extract(authorization_json, '$.authorizationId') = ?`).run("Approved nothing", target.id);
      expect(Number(changed.changes)).toBe(1);
    } finally { db.close(); }
    const verified = (await call(server, "POST", "/studio/v1/receipts/verify")).body;
    expect(verified).toMatchObject({ ok: false, length: 3, break: { seq: 2, receiptId: target.id, reason: "hash_mismatch" } });
  });

  it("an edit to any field of one stored receipt's audit record fails verify at exactly that receipt, in the middle or the newest (fake detector)",
    async () => {
      const { server, store } = await start();
      const chain = await approvedChain(server);
      const edits: Record<string, string> = {
        "resource renamed": "json_set(authorization_json, '$.resource', 'x.interrupt')",
        "resource removed": "json_remove(authorization_json, '$.resource')",
        "protocol changed, so core cannot read the log": "json_set(authorization_json, '$.protocol', 'omega-operation-authorization/v9')",
        "a metadata key added": "json_set(authorization_json, '$.metadata.note', 'added later')"
      };
      for (const [what, edit] of Object.entries(edits)) {
        for (const target of [chain[1]!, chain[2]!]) {
          const restore = await editReceiptRow(store, target.id, edit);
          const verified = await call(server, "POST", "/studio/v1/receipts/verify");
          expect.soft(verified.status, what).toBe(200);
          expect.soft(verified.body, `${what} on receipt ${target.seq}`).toMatchObject({
            ok: false, length: 3, break: { seq: target.seq, receiptId: target.id, reason: "envelope_mismatch" }
          });
          await restore();
          expect((await call(server, "POST", "/studio/v1/receipts/verify")).body, `${what} put back`).toMatchObject({ ok: true, length: 3 });
        }
      }
    });

  it("after a restart a receipt whose row's resource was renamed is still listed, the next receipt follows it, and verify still fails there",
    async () => {
      const first = await start();
      const newest = (await approvedChain(first.server))[2]!;
      await editReceiptRow(first.store, newest.id, "json_set(authorization_json, '$.resource', 'x.interrupt')");
      await first.close();
      const again = await open(first.store);
      cleanups.push(again.close);
      const listed = (await call<StudioReceiptList>(again.server, "GET", "/studio/v1/receipts")).body;
      expect(listed.total).toBe(3);
      expect(listed.receipts[0]).toMatchObject({ id: newest.id, seq: 3 });
      expect((await call(again.server, "POST", "/studio/v1/runs", { entry: "wait-answer", input: {} })).status).toBe(200);
      const next = (await call<StudioReceiptList>(again.server, "GET", "/studio/v1/receipts")).body.receipts[0]!;
      expect(next).toMatchObject({ seq: 4, previousHash: newest.hash });
      expect((await call(again.server, "POST", "/studio/v1/receipts/verify")).body).toMatchObject({
        ok: false, length: 4, break: { seq: 3, receiptId: newest.id, reason: "envelope_mismatch" }
      });
    });

  it("a newest receipt edited while omega dev is stopped never lends its seq: after a restart the next write is seq 4 and verify breaks at 3",
    async () => {
      const edits = [
        { what: "its receipt removed", edit: "json_remove(authorization_json, '$.metadata.studioReceipt')", reason: "unreadable", named: false },
        { what: "a row nothing can read", edit: "'{not json'", reason: "unreadable", named: false },
        { what: "its seq field changed to 7", edit: "json_set(authorization_json, '$.metadata.studioReceipt.seq', 7)", reason: "hash_mismatch", named: true }
      ];
      for (const { what, edit, reason, named } of edits) {
        const first = await start();
        const newest = (await approvedChain(first.server))[2]!;
        await first.close();
        await editReceiptRow(first.store, newest.id, edit);
        const again = await open(first.store);
        cleanups.push(again.close);
        expect((await call(again.server, "POST", "/studio/v1/runs", { entry: "wait-answer", input: {} })).status, what).toBe(200);
        const listed = (await call<StudioReceiptList>(again.server, "GET", "/studio/v1/receipts")).body;
        expect.soft(listed.receipts[0], `${what}: the next write`).toMatchObject({ seq: 4, action: "run.start" });
        expect.soft(listed.receipts.filter((receipt) => receipt.seq === 3 && receipt.id !== newest.id), `${what}: nothing else at seq 3`).toEqual([]);
        expect.soft(listed.total, `${what}: total counts every stored row`).toBe(4);
        expect.soft((await call(again.server, "POST", "/studio/v1/receipts/verify")).body, what).toMatchObject({
          ok: false, length: 4, break: { seq: 3, receiptId: named ? newest.id : null, reason }
        });
      }
    });
});
