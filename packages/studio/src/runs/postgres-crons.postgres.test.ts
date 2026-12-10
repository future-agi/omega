// The cron store on the Postgres run store: the schedule, the firing ledger and the claim of a firing are rows every server on
// the database shares. Two stores opened on one schema stand for two servers: one acts, the other reads. A managed owner's
// writes go through its revision gate. Runs only when OMEGA_TEST_POSTGRES_URL names a database.
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { StudioCronScheduler, type StudioCronStoreLike } from "./crons.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const MINUTE = 60_000;
const START = Date.parse("2026-11-12T10:00:30.000Z");
/** The scheduled time of the cron's nth firing (every minute), as text and in epoch ms. */
const slotText = (minute: number) => `2026-11-12T10:${String(minute).padStart(2, "0")}:00.000Z`;
const slotMs = (minute: number) => Date.parse(slotText(minute));

/** The part of the cron store these cases use, as the Postgres store hands it out (every call is a promise). */
interface CronRow { readonly id: string; readonly nextRunAt: string | null; readonly paused: boolean; readonly threadId: string | null }
interface CronStore {
  create(input: { threadId: string | null; entryId: string; schedule: ReturnType<typeof parseStudioCronSchedule>; request: object; createdBy: string }): Promise<CronRow>;
  get(id: string): Promise<CronRow | undefined>;
  due(now: number): Promise<CronRow[]>;
  claim(row: CronRow, next: number | null): Promise<{ scheduledAt: string; idempotencyKey: string } | undefined>;
  skipMissed(row: CronRow, now: number): Promise<boolean>;
  settle(cronId: string, scheduledAt: string, outcome: { runId: string } | { skipped: string }): Promise<void>;
  firings(cronId: string): Promise<Array<{ state: string; runId: string | null; scheduledAt: string }>>;
}
type CronOptions = { clock?: () => number; claimant?: { server: string; process: string }; runtime?: RuntimeIdentity };
const cronsOf = (store: PostgresStudioRunStore, options: CronOptions = {}): CronStore =>
  (store as unknown as { crons(options: CronOptions): CronStore }).crons(options);

const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;
const hourly = () => parseStudioCronSchedule("* * * * *");
const input = (threadId: string | null = null) => ({ threadId, entryId: "greet", schedule: hourly(), request: { entry: "greet", input: { name: "Ada" } }, createdBy: "token-digest" });

describe.skipIf(url === undefined || url === "")("the cron store on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string, servers = 1) {
    const schema = `omega_crons_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const stores: PostgresStudioRunStore[] = [];
    for (let index = 0; index < servers; index += 1) {
      const store = await createPostgresStudioRunStore(url!, { schema, max: 4 });
      cleanups.push(() => store.close());
      stores.push(store);
    }
    const pool: PostgresPool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    return { stores, pool };
  }
  async function admit(pool: PostgresPool, revision: number, generation: number) {
    await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
      VALUES ($1, 'dep-1', 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000, 'prepared')`, [key(revision)]);
    await transaction(pool, "admit", async (sql) => {
      const current = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0];
      await sql("INSERT INTO studio_admission_ledger VALUES ('dep-1', $1, NULL, $2, $3, NULL, NULL)", [generation + 1, key(revision), current?.identity ?? null]);
      if (current === undefined) await sql("INSERT INTO studio_admission VALUES ('dep-1', $1, $2)", [generation + 1, key(revision)]);
      else await sql("UPDATE studio_admission SET generation = $1, identity = $2 WHERE deployment_id = 'dep-1'", [generation + 1, key(revision)]);
      await sql("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = 'dep-1' AND phase = 'active'");
      await sql("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(revision)]);
    });
  }

  it("a cron whose request carries a providerFileId is refused with 400 as on the local store, and nothing is written", async () => {
    const { stores: [first], pool } = await open("providerfile");
    const crons = cronsOf(first!, { clock: () => START });
    const request = { entry: "greet", input: { parts: [{ type: "file", providerFileId: "file-synthetic-1" }] } };
    await expect(crons.create({ ...input(), request })).rejects.toMatchObject({ code: "provider_file_id_not_allowed", status: 400 });
    expect(Number((await pool.query("SELECT count(*) AS n FROM studio_crons")).rows[0]!.n)).toBe(0);
  });

  it("the keyed create path (an idempotent HTTP create) refuses a providerFileId too, and stores neither the cron nor the key", async () => {
    const { stores: [first], pool } = await open("providerfilekeyed");
    const crons = (first as unknown as { crons(options: CronOptions): { keyed(request: object, status: number, write: (tx: { create(input: object): Promise<unknown> }) => Promise<unknown>): Promise<unknown> } }).crons({ clock: () => START });
    const request = { entry: "greet", input: { parts: [{ type: "file", providerFileId: "file-synthetic-2" }] } };
    const keyedRequest = { headers: { "idempotency-key": "synthetic-cron-key-0001" }, serveScoped: false, method: "POST", path: "/studio/v1/crons", body: {} };
    await expect(crons.keyed(keyedRequest, 201, (tx) => tx.create({ ...input(), request }))).rejects.toMatchObject({ code: "provider_file_id_not_allowed", status: 400 });
    expect(Number((await pool.query("SELECT count(*) AS n FROM studio_crons")).rows[0]!.n)).toBe(0);
    expect(Number((await pool.query("SELECT count(*) AS n FROM studio_write_keys")).rows[0]!.n)).toBe(0);
  });

  it("a cron one store creates is read, due and claimed by another store on the same schema", async () => {
    const { stores: [first, second] } = await open("shared", 2);
    const a = cronsOf(first!, { clock: () => START }), b = cronsOf(second!, { clock: () => START + MINUTE });
    const made = await a.create(input());
    expect(made.nextRunAt).toBe(slotText(1));
    expect(await b.get(made.id)).toEqual(made);
    const [due] = await b.due(START + MINUTE);
    expect(due?.id).toBe(made.id);
    const firing = await b.claim(due!, slotMs(2));
    expect(firing?.scheduledAt).toBe(slotText(1));
    expect((await a.get(made.id))?.nextRunAt).toBe(slotText(2));
    expect(await a.due(START + MINUTE)).toEqual([]);
    await a.settle(made.id, firing!.scheduledAt, { runId: "run-1" });
    expect(await b.firings(made.id)).toEqual([{ cronId: made.id, scheduledAt: "2026-11-12T10:01:00.000Z", idempotencyKey: firing!.idempotencyKey, runId: "run-1", state: "started", reason: null }]);
  });

  it("two stores claiming one slot at the same time: exactly one gets the firing", async () => {
    const { stores: [first, second, third] } = await open("race", 3);
    const clock = () => START + MINUTE;
    const claimants = [cronsOf(first!, { clock, claimant: { server: "dep@1", process: "p1" } }), cronsOf(second!, { clock, claimant: { server: "dep@1", process: "p2" } }),
      cronsOf(third!, { clock, claimant: { server: "dep@2", process: "p3" } })];
    const made = await cronsOf(first!, { clock: () => START }).create(input());
    for (let round = 1; round <= 5; round += 1) {
      const rows = await claimants[0]!.due(slotMs(round) + 5_000);
      expect(rows).toHaveLength(1);
      const outcomes = await Promise.all(claimants.map((store) => store.claim(rows[0]!, slotMs(round + 1))));
      expect(outcomes.filter((outcome) => outcome !== undefined)).toHaveLength(1);
    }
    const recorded = await claimants[1]!.firings(made.id);
    expect(recorded).toHaveLength(5);
    expect(new Set(recorded.map((row) => row.scheduledAt)).size).toBe(5);
    expect(recorded.every((row) => row.state === "claimed")).toBe(true);
  });

  it("a thread-bound cron is a row that refers to the Postgres thread and goes with it; a missing thread takes none", async () => {
    const { stores: [first, second], pool } = await open("thread", 2);
    const at = new Date(START).toISOString();
    await first!.threads.create({ id: "thread-1", entryId: null, name: "bound", metadata: {}, createdAt: at, updatedAt: at });
    const a = cronsOf(first!, { clock: () => START }), b = cronsOf(second!, { clock: () => START });
    const made = await a.create(input("thread-1"));
    expect(made.threadId).toBe("thread-1");
    expect(await b.get(made.id)).toMatchObject({ id: made.id, threadId: "thread-1" });
    await expect(b.create(input("thread-missing"))).rejects.toBeDefined();
    expect((await pool.query("SELECT count(*) AS n FROM studio_crons")).rows[0]?.n).toBe("1");
    expect(await second!.threads.delete("thread-1")).toBe(true);
    expect(await a.get(made.id)).toBeUndefined();
    expect((await pool.query("SELECT count(*) AS n FROM studio_crons")).rows[0]?.n).toBe("0");
  });

  it("a managed owner claims under its current admission and a lease that is gone claims nothing and moves no time", async () => {
    const { stores: [first, second], pool } = await open("gate", 2);
    await admit(pool, 1, 0);
    const owner = cronsOf(first!, { clock: () => START, runtime: runtime(1) });
    const reader = cronsOf(second!, { clock: () => START });
    const made = await reader.create(input());
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const [due] = await owner.due(slotMs(1) + 5_000);
    const firing = await owner.claim(due!, slotMs(2));
    expect(firing?.scheduledAt).toBe(slotText(1));
    expect(admission).toHaveBeenCalled();
    expect((await reader.get(made.id))?.nextRunAt).toBe(slotText(2));

    // Its lease ends: the next slot is neither claimed nor skipped, and the cron keeps its time for a server that holds the admission.
    await pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(1)]);
    const next = (await reader.get(made.id))!;
    await expect(owner.claim(next, slotMs(3))).rejects.toThrow("Revision ownership lost");
    await expect(owner.skipMissed(next, slotMs(2) + 10 * MINUTE)).rejects.toThrow("Revision ownership lost");
    expect((await reader.get(made.id))?.nextRunAt).toBe(slotText(2));
    expect(await reader.firings(made.id)).toHaveLength(1);
  });

  it("a revision that is no longer the current admission claims nothing", async () => {
    const { stores: [first], pool } = await open("displaced", 1);
    await admit(pool, 1, 0);
    await admit(pool, 2, 1);
    const old = cronsOf(first!, { clock: () => START, runtime: runtime(1) });
    const current = cronsOf(first!, { clock: () => START, runtime: runtime(2) });
    const made = await current.create(input());
    const [due] = await current.due(slotMs(1) + 5_000);
    await expect(old.claim(due!, slotMs(2))).rejects.toThrow("Revision ownership lost");
    expect(await current.firings(made.id)).toEqual([]);
    expect((await current.claim(due!, slotMs(2)))?.scheduledAt).toBe(slotText(1));
  });

  it("a loop that is stopped while its claim is committing starts no run: the claimed firing is left for the settle of unstarted claims", async () => {
    const { stores: [first], pool } = await open("stopping", 1);
    const real = cronsOf(first!, { clock: () => slotMs(1) + 5_000 });
    const made = await cronsOf(first!, { clock: () => START }).create(input());
    // The real store, with its claim held open until the test lets it commit.
    let release!: () => void, claiming!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { claiming = resolve; });
    const store = new Proxy(real as unknown as StudioCronStoreLike, {
      get(target, name, receiver) {
        if (name !== "claim") return Reflect.get(target, name, receiver) as unknown;
        return async (...args: Parameters<StudioCronStoreLike["claim"]>) => { claiming(); await held; return target.claim(...args); };
      }
    });
    const fired: string[] = [];
    const scheduler = new StudioCronScheduler({ store, clock: () => slotMs(1) + 5_000, tickMs: 60_000, fire: async (firing) => { fired.push(firing.scheduledAt); return { runId: "run-1" }; } });
    scheduler.tick();
    await started;
    const stopped = scheduler.stop();
    release();
    await stopped;
    expect(fired).toEqual([]);
    expect((await pool.query("SELECT state FROM studio_cron_firings WHERE cron_id = $1", [made.id])).rows).toEqual([{ state: "claimed" }]);
  });
});
