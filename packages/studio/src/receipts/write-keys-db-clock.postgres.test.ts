// A keyed write's lease, its staged receipt's grace and its fence on a Postgres run store URL are judged on the DATABASE's clock, never
// a server's: a server whose own clock is a minute off neither takes a live lease or a fresh receipt early nor keeps a lapsed one. Also
// here: the lease's heartbeat renewing the key, a store write the first holder makes after a takeover refused, exactly one receipt per
// committed keyed write across servers that stopped between commit and append, and a retry of a keyed evaluate that another server took
// over. Time "passes" by moving what the database stored back, as its clock moving on would. Runs only when OMEGA_TEST_POSTGRES_URL
// names a database; the URL is never printed.
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStudioControls, type StudioControls } from "../interrupts/controls.js";
import { openPostgresPool, type PostgresPool } from "../runs/postgres-connection.js";
import { WRITE_KEY_HEARTBEAT_MS, WRITE_KEY_LEASE_MS } from "../runs/postgres-run-keys.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STAGED_RECEIPT_GRACE_MS } from "./staged-receipts.js";
import { receipted } from "./write-receipts.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("5".repeat(64), "hex"), deployment: "test-deployment" };
const SKEW_MS = 60_000;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

type Handle = (context: StudioRouteContext) => Promise<void>;
const route = (operationId: string, handle: Handle): StudioRoute => ({
  method: "POST", path: "/studio/v1/datasets/{datasetId}/rows", group: "api", operationId, handle
}) as StudioRoute;
const answering = (status: number, body: unknown): Handle => async (context) => { context.reply.json(status, body); };

/** One server: its own SQLite file (and audit file) in `dir`, its own connections to `schema`, its own clock. */
async function server(dir: string, name: string, schema: string, cleanups: Array<() => Promise<void> | void>, clock: () => Date) {
  const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
  const devStore = await StudioDevStore.open({
    location: path.join(dir, `${name}.sqlite`), clock, runs: external.runs,
    runStore: {
      index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
      writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects,
      interrupts: external.store.interrupts, deletion: external.store.deletion, close: () => external.close()
    }
  });
  const controls: StudioControls = await openStudioControls(devStore);
  cleanups.push(async () => { controls.close(); devStore.close(); await external.close(); });
  return { state: { maxBodyBytes: 1_000_000, devStore, controls }, controls, devStore };
}
type Server = Awaited<ReturnType<typeof server>>;

/** One request with `key` through receipted(); resolves to what the route's caller was sent. */
async function write(state: unknown, key: string, handle: Handle = answering(201, { id: "row-1" }), operationId = "addDatasetRow") {
  const req = Object.assign(Readable.from([Buffer.from("{}")]), {
    headers: { "idempotency-key": key, "content-type": "application/json" }, rawHeaders: [], method: "POST", url: "/studio/v1/datasets/set-1/rows"
  }) as unknown as IncomingMessage;
  const res = { headersSent: false, setHeader: vi.fn(), getHeader: vi.fn(() => undefined) } as unknown as ServerResponse;
  const reply = { res, json: vi.fn(), head: vi.fn(), html: vi.fn(), error: vi.fn(), stream: vi.fn(() => res), redact: {} };
  const context = { state, url: new URL("http://127.0.0.1/studio/v1/datasets/set-1/rows"), params: { datasetId: "set-1" }, req, res, reply } as unknown as StudioRouteContext;
  await receipted(route(operationId, handle), context);
  return reply.json.mock.calls.at(-1) as [number, unknown, Record<string, string> | undefined] | undefined;
}

describe.skipIf(url === undefined || url === "")("lease, grace and fence on the database's clock (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-db-clock-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const schema = `omega_db_clock_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const pool: PostgresPool = await openPostgresPool(url!, schema, 2);
    cleanups.push(() => pool.end());
    const skewed = (ms: number) => () => new Date(Date.now() + ms);
    const staged = async () => Number((await pool.query("SELECT count(*)::int AS n FROM studio_receipt_outbox")).rows[0]?.n);
    return {
      dir, pool, staged, skewed,
      server: (name: string, skew = 0): Promise<Server> => server(dir, name, schema, cleanups, skewed(skew)),
      /** The database's clock moves on by `ms`: a receipt staged earlier has been staged that much longer. */
      ageStaged: (ms: number) => pool.query("UPDATE studio_receipt_outbox SET staged_at = staged_at - $1 * interval '1 millisecond'", [ms]),
      /** The key's pending lease lapses on the database's clock. */
      lapse: (key: string) => pool.query(`UPDATE studio_write_keys SET expires_at = to_char((expires_at::timestamptz - $2 * interval '1 millisecond') AT TIME ZONE 'UTC', ${ISO}) WHERE key = $1`, [key, WRITE_KEY_LEASE_MS + 1_000]),
      expiry: async (key: string) => Date.parse(String((await pool.query("SELECT expires_at FROM studio_write_keys WHERE key = $1", [key])).rows[0]?.expires_at))
    };
  }
  const receiptsOf = async (controls: StudioControls) => (await controls.receipts.list()).receipts;
  const crashOnce = (server: Server) => vi.spyOn(server.controls.receipts, "append").mockRejectedValueOnce(new Error("stopped before the receipt"));

  it("DB-CLOCK: a server whose clock runs a minute ahead does not take a receipt staged a second ago", async () => {
    const { server: open1, staged } = await open("grace_ahead");
    const first = await open1("first");
    crashOnce(first);
    const written = await write(first.state, "key-fresh");
    expect(written?.[0]).toBe(201);
    expect(await staged()).toBe(1);
    // Another server starts; its clock says the receipt has waited a minute, the database's says a second.
    const second = await open1("second", SKEW_MS);
    expect(await receiptsOf(second.controls)).toEqual([]);
    expect(await staged()).toBe(1);
  });

  it("DB-CLOCK: a receipt staged 31 s ago is taken by a server whose clock runs a minute behind, one staged by a server whose clock ran ahead too", async () => {
    const { server: open1, staged, ageStaged } = await open("grace_behind");
    const first = await open1("first", SKEW_MS);
    crashOnce(first);
    expect((await write(first.state, "key-stale"))?.[0]).toBe(201);
    expect(await staged()).toBe(1);
    await ageStaged(STAGED_RECEIPT_GRACE_MS + 1_000);
    const second = await open1("second", -SKEW_MS);
    expect((await receiptsOf(second.controls)).length).toBe(1);
    expect(await staged()).toBe(0);
  });

  it("(guard) the grace boundary on the database's clock: staged 29 s ago is not taken, 31 s ago is, once", async () => {
    const { server: open1, staged, ageStaged } = await open("grace_boundary");
    const first = await open1("first");
    crashOnce(first);
    await write(first.state, "key-boundary");
    await ageStaged(29_000);
    const early = await open1("early");
    expect(await receiptsOf(early.controls)).toEqual([]);
    expect(await staged()).toBe(1);
    await ageStaged(2_000);
    const late = await open1("late");
    expect(await receiptsOf(late.controls)).toHaveLength(1);
    expect(await staged()).toBe(0);
    const after = await open1("after");
    expect(await receiptsOf(after.controls)).toEqual([]);
  });

  it("(guard) a committed keyed write has exactly one receipt across two servers that stopped between commit and append", async () => {
    const { server: open1, pool, staged, ageStaged } = await open("counts");
    const servers = [await open1("a"), await open1("b")];
    const keys = Array.from({ length: 8 }, (_, index) => `key-count-${String(index)}`);
    // Every third write: the server stops after its commit and before its receipt is in the trail.
    let calls = 0;
    for (const s of servers) {
      const real = s.controls.receipts.append.bind(s.controls.receipts);
      vi.spyOn(s.controls.receipts, "append").mockImplementation(async (...args: Parameters<typeof real>) => {
        calls += 1;
        if (calls % 3 === 0) throw new Error("stopped before the receipt");
        return real(...args);
      });
    }
    for (const [index, key] of keys.entries()) expect((await write(servers[index % 2]!.state, key))?.[0]).toBe(201);
    // A retry of each key on the other server replays the stored answer and runs nothing again.
    for (const [index, key] of keys.entries()) expect((await write(servers[(index + 1) % 2]!.state, key, answering(500, { never: "run" })))?.[2]).toMatchObject({ "idempotent-replayed": "true" });
    await ageStaged(STAGED_RECEIPT_GRACE_MS + 1_000);
    // Two more servers start at once and race for what is left.
    const sweepers = await Promise.all([open1("c"), open1("d")]);
    const committed = (await pool.query("SELECT receipt_id FROM studio_write_keys WHERE receipt_id IS NOT NULL")).rows.map((row) => String(row.receipt_id));
    expect(committed).toHaveLength(keys.length);
    const trail = (await Promise.all([...servers, ...sweepers].map((s) => receiptsOf(s.controls)))).flat().map((receipt) => receipt.id);
    for (const id of committed) expect(trail.filter((seen) => seen === id), id).toHaveLength(1);
    expect(trail).toHaveLength(keys.length);
    expect(await staged()).toBe(0);
  }, 60_000);

  it("(guard) the heartbeat renews a leased key while its write runs, a lease at a time", async () => {
    const { server: open1, pool } = await open("heartbeat");
    const first = await open1("first");
    const expiry = async () => Date.parse(String((await pool.query("SELECT expires_at FROM studio_write_keys WHERE key = 'key-beat'")).rows[0]?.expires_at));
    const seen: number[] = [];
    const slow: Handle = async (context) => {
      seen.push(await expiry());
      await new Promise((resolve) => setTimeout(resolve, WRITE_KEY_HEARTBEAT_MS + 1_500));
      seen.push(await expiry());
      context.reply.json(200, { status: "cancelled" });
    };
    const before = Date.now();
    expect((await write(first.state, "key-beat", slow, "cancelRun"))?.[0]).toBe(200);
    expect(seen[1]!).toBeGreaterThan(seen[0]! + 1_000);
    // The first lease ran a lease from the key's start, the renewed one a lease from the beat: both from the database's now.
    expect(seen[0]!).toBeLessThanOrEqual(before + WRITE_KEY_LEASE_MS + 2_000);
    expect(seen[1]!).toBeLessThanOrEqual(Date.now() + WRITE_KEY_LEASE_MS);
    expect(seen[1]!).toBeGreaterThan(before + WRITE_KEY_HEARTBEAT_MS);
  }, 30_000);

  it("FENCE: the first holder's store write is refused once its key was taken over, and the new holder's is kept", async () => {
    const { server: open1, pool, lapse } = await open("fence");
    const [a, b] = [await open1("a"), await open1("b")];
    await pool.query("CREATE TABLE fence_scratch (who text)");
    const keysA = a.devStore.records.writeKeys, keysB = b.devStore.records.writeKeys;
    const stopped = await keysA.begin("fence-key", "fp", WRITE_KEY_LEASE_MS);
    if (stopped.kind !== "new") throw new Error("expected a new key");
    const insert = (who: string) => async (sql: (text: string, values?: readonly unknown[]) => Promise<unknown>) => { await sql("INSERT INTO fence_scratch (who) VALUES ($1)", [who]); };
    // While it holds the key its write is kept.
    await keysA.fenced!(stopped.reservation, insert("first, live"));
    await lapse("fence-key");
    const taken = await keysB.begin("fence-key", "fp", WRITE_KEY_LEASE_MS);
    if (taken.kind !== "new") throw new Error("expected a takeover");
    await expect(keysA.fenced!(stopped.reservation, insert("first, late"))).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
    await keysB.fenced!(taken.reservation, insert("second"));
    expect((await pool.query("SELECT who FROM fence_scratch ORDER BY who")).rows.map((row) => row.who)).toEqual(["first, live", "second"]);
  });

  it("FENCE: a keyed evaluate retried on another server after its lease lapsed is taken over, and the first server's late write and answer are refused", async () => {
    const { server: open1, pool, lapse } = await open("takeover");
    const [a, b] = [await open1("a"), await open1("b")];
    await pool.query("CREATE TABLE fence_scratch (who text)");
    const stored = async (context: StudioRouteContext, who: string) => {
      const keys = context.state.devStore.records.writeKeys;
      await keys.fenced!(context.writeReservation!, async (sql) => { await sql("INSERT INTO fence_scratch (who) VALUES ($1)", [who]); });
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow: Handle = async (context) => { await gate; await stored(context, "a"); context.reply.json(201, { by: "a" }); };
    const first = write(a.state, "key-eval", slow, "evaluateRun");
    const firstSettled = first.then(() => undefined, (error: unknown) => error);
    for (let tries = 0; tries < 100 && (await pool.query("SELECT 1 FROM studio_write_keys WHERE key = 'key-eval'")).rows.length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    // The key is live: the retry on the other server is told it is in flight.
    await expect(write(b.state, "key-eval", answering(201, { by: "b" }), "evaluateRun")).rejects.toMatchObject({ code: "idempotency_in_flight", status: 409 });
    await lapse("key-eval");
    const retried = await write(b.state, "key-eval", async (context) => { await stored(context, "b"); context.reply.json(201, { by: "b" }); }, "evaluateRun");
    expect(retried?.[0]).toBe(201);
    expect(retried?.[1]).toEqual({ by: "b" });
    release();
    expect(await firstSettled).toMatchObject({ code: "idempotency_conflict", status: 409 });
    expect((await pool.query("SELECT who FROM fence_scratch")).rows.map((row) => row.who)).toEqual(["b"]);
    const replayed = await write(a.state, "key-eval", answering(500, { never: "run" }), "evaluateRun");
    expect([replayed?.[0], replayed?.[1]]).toEqual([201, { by: "b" }]);
    // One receipt for the one write that was kept, in the trail of the server that kept it.
    expect([...(await receiptsOf(a.controls)), ...(await receiptsOf(b.controls))]).toHaveLength(1);
  }, 30_000);
});
