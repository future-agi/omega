// A keyed write's audit receipt and its commit, on a Postgres run store URL: a write whose transaction rolls back leaves no
// receipt; a write that commits has exactly one, also when the server stopped between the commit and the receipt (a retry or
// the next start of a server on the URL puts it in the trail). The write goes through receipted() on the real store, the real
// controls and a real audit file; its route is a synthetic one that answers through reply.json. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database; the URL is never printed.
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STUDIO_RECEIPT_HEADER } from "@omega/studio-protocol";
import { openStudioControls, type StudioControls } from "../interrupts/controls.js";
import { openPostgresPool, type PostgresPool } from "../runs/postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { StudioDevStore } from "../store/dev-store.js";
import { receipted } from "./write-receipts.js";
import { STAGED_RECEIPT_GRACE_MS } from "./staged-receipts.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("5".repeat(64), "hex"), deployment: "test-deployment" };

const route = (answer: { status: number; body: unknown }): StudioRoute => ({
  method: "POST", path: "/studio/v1/datasets/{datasetId}/rows", group: "api", operationId: "addDatasetRow",
  handle: async (context: StudioRouteContext) => { context.reply.json(answer.status, answer.body); }
}) as StudioRoute;

/** One server: its own SQLite file (and audit file) in `dir`, its own connections to `schema` when there is a URL. */
async function server(dir: string, name: string, schema: string | undefined, cleanups: Array<() => Promise<void> | void>, clock?: () => Date) {
  const external = schema === undefined || url === undefined ? undefined : await openStudioRunStoreUrl(url, { schema, masks: TEST_MASKS });
  const devStore = await StudioDevStore.open({
    location: path.join(dir, `${name}.sqlite`), ...(clock === undefined ? {} : { clock }),
    ...(external === undefined ? {} : {
      runs: external.runs,
      runStore: {
        index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
        writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects,
        interrupts: external.store.interrupts, deletion: external.store.deletion, close: () => external.close()
      }
    })
  });
  const controls: StudioControls = await openStudioControls(devStore);
  cleanups.push(async () => { controls.close(); devStore.close(); await external?.close(); });
  const state = { maxBodyBytes: 1_000_000, devStore, controls };
  return { state, controls, devStore };
}

/** One request of the synthetic write with `key`; resolves to what the route's caller was sent. */
async function write(state: unknown, key: string, answer = { status: 201, body: { id: "row-1" } }) {
  const req = Object.assign(Readable.from([Buffer.from("{}")]), {
    headers: { "idempotency-key": key, "content-type": "application/json" }, rawHeaders: [], method: "POST", url: "/studio/v1/datasets/set-1/rows"
  }) as unknown as IncomingMessage;
  const res = { headersSent: false, setHeader: vi.fn(), getHeader: vi.fn(() => undefined) } as unknown as ServerResponse;
  const reply = { res, json: vi.fn(), head: vi.fn(), html: vi.fn(), error: vi.fn(), stream: vi.fn(() => res), redact: {} };
  const context = { state, url: new URL("http://127.0.0.1/studio/v1/datasets/set-1/rows"), params: { datasetId: "set-1" }, req, res, reply } as unknown as StudioRouteContext;
  await receipted(route(answer), context);
  const sent = reply.json.mock.calls;
  return { sent, answer: sent.at(-1) as [number, unknown, Record<string, string> | undefined] | undefined };
}

/** A keyed Continue of `run-1` (the receipt that decides that run's breakpoint pauses): the same real path as `write`. */
async function writeContinue(state: unknown, key: string) {
  const continueRoute = { method: "POST", path: "/studio/v1/runs/{runId}/continue", group: "api", operationId: "continueRun",
    handle: async (context: StudioRouteContext) => { context.reply.json(200, { id: "run-1", status: "running", lastCheckpointId: "cp-1" }); } } as StudioRoute;
  const req = Object.assign(Readable.from([Buffer.from("{}")]), {
    headers: { "idempotency-key": key, "content-type": "application/json" }, rawHeaders: [], method: "POST", url: "/studio/v1/runs/run-1/continue"
  }) as unknown as IncomingMessage;
  const res = { headersSent: false, setHeader: vi.fn(), getHeader: vi.fn(() => undefined) } as unknown as ServerResponse;
  const reply = { res, json: vi.fn(), head: vi.fn(), html: vi.fn(), error: vi.fn(), stream: vi.fn(() => res), redact: {} };
  const context = { state, url: new URL("http://127.0.0.1/studio/v1/runs/run-1/continue"), params: { runId: "run-1" }, req, res, reply } as unknown as StudioRouteContext;
  await receipted(continueRoute, context);
}

describe.skipIf(url === undefined || url === "")("a keyed write's audit receipt on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-write-receipts-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const schema = `omega_write_receipts_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const first = await server(dir, "first", schema, cleanups);
    const pool: PostgresPool = await openPostgresPool(url!, schema, 2);
    cleanups.push(() => pool.end());
    return {
      dir, schema, first, pool, another: (name: string) => server(dir, name, schema, cleanups),
      // The database's clock moved on: a receipt a stopped server left has been waiting long enough for another one to take it.
      waitOutGrace: () => pool.query("UPDATE studio_receipt_outbox SET staged_at = staged_at - $1 * interval '1 millisecond'", [STAGED_RECEIPT_GRACE_MS + 1_000])
    };
  }
  const receiptsOf = async (controls: StudioControls) => (await controls.receipts.list()).receipts;

  it("A-KEYED-WRITE-WHOSE-COMMIT-FAILS-LEAVES-NO-RECEIPT", async () => {
    const { first, pool } = await open("commit_fails");
    // The refusal is deferred, so it is raised by the COMMIT itself, after every statement of the write has run.
    await pool.query(`CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await pool.query(`CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON studio_write_keys DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION refuse_commit()`);
    await expect(write(first.state, "key-commit-fails")).rejects.toThrow();
    expect(await receiptsOf(first.controls)).toEqual([]);
    expect(Number((await pool.query("SELECT count(*)::int AS n FROM studio_write_keys")).rows[0]?.n)).toBe(0);
    // Nothing was staged either: no later start or retry can append a receipt for the write that was not kept.
    expect(Number((await pool.query("SELECT count(*)::int AS n FROM studio_receipt_outbox")).rows[0]?.n)).toBe(0);

    // The same key once the table accepts the write again: the write runs once and is receipted once.
    await pool.query("DROP TRIGGER refuse_commit ON studio_write_keys");
    const retried = await write(first.state, "key-commit-fails");
    expect(retried.answer?.[0]).toBe(201);
    const receipts = await receiptsOf(first.controls);
    expect(receipts).toHaveLength(1);
    expect(retried.answer?.[2]?.[STUDIO_RECEIPT_HEADER]).toBe(receipts[0]!.id);
  });

  it("A-CONTINUE-WHOSE-COMMIT-FAILS-LEAVES-NO-PHANTOM-RECEIPT-ON-A-LATER-DECIDED-PAUSE", async () => {
    const { first, pool } = await open("continue_rolls_back");
    const shared = first.devStore.records.interrupts!;
    const at = "2026-01-01T00:00:00.000Z";
    const { id } = await shared.upsert({ runId: "run-1", workflowId: "wf", kind: "breakpoint", nodeId: "n", label: null, key: "bp", checkpointId: "cp-0",
      reason: "breakpoint", input: null, answerSchema: null, breakpoint: { when: "before", node: "n", path: [], nodes: ["n"] }, expiresAt: null, since: at } as never, at);
    // The run is executing again by the time the pause is looked at, so a Continue receipt would decide the breakpoint.
    vi.spyOn(first.devStore.runStore.index, "get").mockResolvedValue({ id: "run-1", status: "running" } as never);
    await pool.query(`CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await pool.query(`CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON studio_write_keys DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION refuse_commit()`);
    await expect(writeContinue(first.state, "key-continue-rolls-back")).rejects.toThrow();
    expect(await receiptsOf(first.controls)).toEqual([]);
    // Deciding the interrupt afterwards: its row names no receipt, for none of that write exists in any trail.
    await first.controls.interrupts.syncRun("run-1");
    const row = await shared.get(id);
    expect(row?.status).toBe("pending");
    expect(row?.resolution ?? null).toBeNull();
  });

  it("(guard) a keyed write that commits has exactly one receipt, the one its answer and its replay name", async () => {
    const { first, pool } = await open("commit_ok");
    const written = await write(first.state, "key-commit-ok");
    expect(written.answer?.[0]).toBe(201);
    expect(written.answer?.[1]).toEqual({ id: "row-1" });
    const receipts = await receiptsOf(first.controls);
    expect(receipts).toHaveLength(1);
    const [receipt] = receipts;
    expect(receipt).toMatchObject({
      actor: "local", action: "write", operationId: "addDatasetRow", summary: "Added a test",
      runId: null, threadId: null, interruptId: null, detail: { status: null }
    });
    expect(written.answer?.[2]?.[STUDIO_RECEIPT_HEADER]).toBe(receipt!.id);
    expect((await pool.query("SELECT receipt_id FROM studio_write_keys WHERE key = 'key-commit-ok'")).rows[0]?.receipt_id).toBe(receipt!.id);

    const replayed = await write(first.state, "key-commit-ok", { status: 500, body: { never: "run" } });
    expect(replayed.answer?.[0]).toBe(201);
    expect(replayed.answer?.[2]).toMatchObject({ "idempotent-replayed": "true", [STUDIO_RECEIPT_HEADER]: receipt!.id });
    expect(await receiptsOf(first.controls)).toHaveLength(1);
  });

  it("A-COMMITTED-WRITE-WHOSE-SERVER-STOPPED-BEFORE-ITS-RECEIPT-GETS-IT-WHEN-THE-KEY-IS-RETRIED", async () => {
    const { first, pool, waitOutGrace } = await open("retry_recovers");
    // The server stops after the commit and before the receipt is in the trail: its append never happens.
    const append = vi.spyOn(first.controls.receipts, "append").mockRejectedValueOnce(new Error("stopped before the receipt"));
    const written = await write(first.state, "key-stopped");
    expect(written.answer?.[0]).toBe(201);
    const named = written.answer?.[2]?.[STUDIO_RECEIPT_HEADER];
    expect(typeof named).toBe("string");
    expect(append).toHaveBeenCalled();
    expect((await pool.query("SELECT receipt_id FROM studio_write_keys WHERE key = 'key-stopped'")).rows[0]?.receipt_id).toBe(named);

    // The retry (after the first server's grace) replays the answer, runs nothing again, and the receipt the answer names is in the trail exactly once.
    await waitOutGrace();
    const replayed = await write(first.state, "key-stopped", { status: 500, body: { never: "run" } });
    expect(replayed.answer?.[0]).toBe(201);
    expect(replayed.answer?.[2]?.[STUDIO_RECEIPT_HEADER]).toBe(named);
    const receipts = await receiptsOf(first.controls);
    expect(receipts.map((receipt) => receipt.id)).toEqual([named]);
    expect(receipts[0]).toMatchObject({ actor: "local", action: "write", operationId: "addDatasetRow", summary: "Added a test" });
  });

  it("A-COMMITTED-WRITE-WHOSE-SERVER-STOPPED-BEFORE-ITS-RECEIPT-GETS-IT-WHEN-A-SERVER-STARTS", async () => {
    const { first, another, waitOutGrace } = await open("start_recovers");
    vi.spyOn(first.controls.receipts, "append").mockRejectedValueOnce(new Error("stopped before the receipt"));
    const written = await write(first.state, "key-stopped-start");
    const named = written.answer?.[2]?.[STUDIO_RECEIPT_HEADER];
    expect(typeof named).toBe("string");
    expect(await receiptsOf(first.controls)).toEqual([]);

    // Another server starts on the same URL once the grace has passed: its trail takes the receipt, once, and a third start adds no copy.
    await waitOutGrace();
    const second = await another("second");
    const receipts = await receiptsOf(second.controls);
    expect(receipts.map((receipt) => receipt.id)).toEqual([named]);
    const third = await another("third");
    expect(await receiptsOf(third.controls)).toEqual([]);
  });

  it("(guard) without a run store URL a keyed write is receipted before its answer, as before", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-write-receipts-local-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const local = await server(dir, "local", undefined, cleanups);
    const written = await write(local.state, "key-local");
    expect(written.answer?.[0]).toBe(201);
    const receipts = await receiptsOf(local.controls);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ actor: "local", action: "write", operationId: "addDatasetRow", summary: "Added a test", detail: { status: null } });
    expect(written.answer?.[2]?.[STUDIO_RECEIPT_HEADER]).toBe(receipts[0]!.id);
    const replayed = await write(local.state, "key-local", { status: 500, body: { never: "run" } });
    expect(replayed.answer?.[2]).toMatchObject({ "idempotent-replayed": "true", [STUDIO_RECEIPT_HEADER]: receipts[0]!.id });
    expect(await receiptsOf(local.controls)).toHaveLength(1);
  });
});
