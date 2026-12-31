// The owner of a queue is killed with SIGKILL while it writes a batch, and another process takes over from what the
// database holds. A sweep of expired leases is the one mutation that writes several events at once, so every owner
// here dies inside a sweep of 250 leases in batches of 100. The takeover must settle each item exactly once.
//
// The PostgreSQL cases use the server OMEGA_TEST_POSTGRES_URL names, or start a private one when `initdb` is on the
// PATH, and are skipped when there is neither.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  createWorkQueueSqliteEventStore,
  type WorkQueueEvent,
  type WorkQueueEventStore,
} from "./harness-os/process-queue/index.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const ITEMS = 250;
const BATCH = 100;
const KEYS = Array.from({ length: ITEMS }, (_, index) => `item-${index}`);
const LEASED_AT = 1_000;
const VISIBILITY_MS = 1_000;
const EXPIRED_AT = LEASED_AT + VISIBILITY_MS + 1;
const WAIT = { timeout: 30_000, interval: 50 };

type StoreOptions =
  | { readonly databasePath: string }
  | { readonly connectionString: string; readonly schema: string; readonly psqlCommand: string };

const INDEX = pathToFileURL(
  resolve(import.meta.dirname, "harness-os", "process-queue", "index.ts"),
).href;

/** Opens the queue, says READY, and on the first input sweeps, drains the queue, and prints the keys it settled. */
const OWNER = `
import { once } from "node:events";
const q = await import(${JSON.stringify(INDEX)});
const { store, dieAt } = JSON.parse(process.env.QUEUE_OWNER);
const queue = q.createWorkQueue({
  eventStore: "databasePath" in store ? q.createWorkQueueSqliteEventStore(store) : q.createWorkQueuePostgresEventStore(store),
  leaseVisibilityMs: ${VISIBILITY_MS},
  groupCommitSize: ${BATCH},
});
if (dieAt !== undefined) {
  Object.defineProperty(queue.list()[dieAt].payload, "toJSON", {
    value() {
      process.kill(process.pid, "SIGKILL");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  });
}
process.stdout.write("READY\\n");
await once(process.stdin, "data");
const now = ${EXPIRED_AT};
queue.expireLeases({ now });
const settled = [];
for (let leased; (leased = queue.lease("successor", { now })) !== undefined; ) {
  queue.complete(leased.leaseId, { now });
  settled.push(leased.item.idempotencyKey);
}
process.stdout.write("SETTLED " + JSON.stringify(settled) + "\\n");
process.exit(0);
`;

const started: ChildProcess[] = [];
afterEach(() => {
  for (const child of started.splice(0)) child.kill("SIGKILL");
});

/** Start a process that owns the queue in `store`. With `dieAt` it kills itself while it stores that item's event. */
async function startOwner(store: StoreOptions, dieAt?: number) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", OWNER], {
    cwd: resolve(import.meta.dirname, ".."),
    env: { ...process.env, QUEUE_OWNER: JSON.stringify({ store, dieAt }) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  started.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    err += String(chunk);
  });
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  await vi.waitFor(() => expect(out, err).toContain("READY"), { ...WAIT, timeout: 60_000 });
  return {
    sweep: () => child.stdin.write("go\n"),
    kill: () => child.kill("SIGKILL"),
    /** The signal that ended the process, once it has ended without settling anything. */
    async death() {
      const [, signal] = await closed;
      expect(out).not.toContain("SETTLED");
      return signal;
    },
    async settled() {
      const [code] = await closed;
      expect(code, err).toBe(0);
      return JSON.parse(/SETTLED (.*)/.exec(out)?.[1] ?? "null") as string[];
    },
  };
}

/** Every item is leased to a worker that never comes back. */
function seed(eventStore: WorkQueueEventStore): void {
  const queue = createWorkQueue({ eventStore, leaseVisibilityMs: VISIBILITY_MS });
  for (const idempotencyKey of KEYS)
    queue.enqueue({ idempotencyKey, kind: "job", payload: {} }, { now: 0 });
  for (const _ of KEYS) queue.lease("lost-worker", { now: LEASED_AT });
  queue.close?.();
}

const expiredKeys = (events: readonly WorkQueueEvent[]) =>
  events.filter((event) => event.type === "expired").map((event) => event.item.idempotencyKey);

/** The log has no gap, each item expired once and was settled once, and the successor settled each item once. */
function expectSettledOnce(events: readonly WorkQueueEvent[], settled: readonly string[]): void {
  expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
  const history = new Map(KEYS.map((key) => [key, [] as string[]]));
  for (const event of events) history.get(event.item.idempotencyKey)?.push(event.type);
  const lifecycle = ["enqueued", "leased", "expired", "leased", "completed"];
  expect([...history]).toEqual(KEYS.map((key) => [key, lifecycle]));
  expect(events).toHaveLength(ITEMS * lifecycle.length);
  expect([...settled].sort()).toEqual([...KEYS].sort());
  const completed = events.filter((event) => event.type === "completed");
  expect(completed.every((event) => event.item.attempts === 1)).toBe(true);
}

describe("an owner killed while it writes a batch to SQLite", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-wq-batch-crash-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { where: "in the middle of the first batch", dieAt: 49, stored: 0 },
    { where: "on the first event of the second batch", dieAt: 100, stored: 100 },
    { where: "in the middle of the second batch", dieAt: 149, stored: 100 },
    { where: "on the last event of the last batch", dieAt: 249, stored: 200 },
  ])(
    "$where leaves only whole batches, and the next owner settles every item once",
    async ({ dieAt, stored }) => {
      const store = { databasePath: join(root, "queue.sqlite") };
      const events = () => {
        const db = new DatabaseSync(store.databasePath);
        try {
          return db
            .prepare("SELECT payload_json FROM omega_work_queue_events ORDER BY event_seq")
            .all()
            .map((row) => JSON.parse(String(row.payload_json)) as WorkQueueEvent);
        } finally {
          db.close();
        }
      };
      seed(createWorkQueueSqliteEventStore(store));

      const owner = await startOwner(store, dieAt);
      owner.sweep();
      expect(await owner.death()).toBe("SIGKILL");
      expect(expiredKeys(events())).toEqual(KEYS.slice(0, stored));

      const successor = await startOwner(store);
      successor.sweep();
      const settled = await successor.settled();
      expectSettledOnce(events(), settled);
    },
    120_000,
  );
});

const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const GIVEN_SERVER = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const CAN_START_SERVER =
  process.getuid?.() !== 0 && spawnSync("initdb", ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(GIVEN_SERVER.length === 0 && !CAN_START_SERVER)(
  "an owner killed while PostgreSQL runs its batch",
  () => {
    let connectionString = GIVEN_SERVER;
    let serverRoot: string | undefined;
    let schema: string;
    let store: StoreOptions;
    let holder: ChildProcess | undefined;

    const psqlArguments = () => ["--no-psqlrc", "-qAt", "-v", "ON_ERROR_STOP=1", connectionString];
    const psql = (sql: string) =>
      execFileSync(PSQL, [...psqlArguments(), "-c", sql], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      }).trim();
    const events = () =>
      JSON.parse(
        psql(
          `SELECT json_agg(payload_json ORDER BY event_seq) FROM "${schema}".omega_work_queue_events`,
        ),
      ) as WorkQueueEvent[];

    beforeAll(async () => {
      if (GIVEN_SERVER.length > 0) return;
      serverRoot = mkdtempSync(`/tmp/pg-queue-crash-${process.pid}-`);
      const data = join(serverRoot, "data");
      const passwordFile = join(serverRoot, "password");
      writeFileSync(passwordFile, "omega-local\n");
      execFileSync(
        "initdb",
        ["-D", data, "-U", "postgres", "-A", "scram-sha-256", `--pwfile=${passwordFile}`],
        { stdio: "ignore" },
      );
      const probe = createServer().listen(0, "127.0.0.1");
      await once(probe, "listening");
      const { port } = probe.address() as AddressInfo;
      probe.close();
      const settings = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${serverRoot} -c shared_buffers=16MB`;
      execFileSync(
        "pg_ctl",
        ["-D", data, "-w", "-l", join(serverRoot, "log"), "-o", settings, "start"],
        { stdio: "ignore" },
      );
      connectionString = `postgresql://postgres:omega-local@127.0.0.1:${port}/postgres?sslmode=disable`;
    }, 120_000);

    afterAll(() => {
      if (serverRoot === undefined) return;
      try {
        execFileSync("pg_ctl", ["-D", join(serverRoot, "data"), "-m", "immediate", "-w", "stop"], {
          stdio: "ignore",
        });
      } finally {
        rmSync(serverRoot, { recursive: true, force: true });
      }
    }, 60_000);

    /** The backend that runs a batch of this test and waits: on the held item, or on another writer's transaction. */
    const waitingBackend = (waitsOn: "advisory" | "transactionid") =>
      vi.waitFor(() => {
        const pid = psql(
          `SELECT pid FROM pg_stat_activity WHERE wait_event = '${waitsOn}' AND query LIKE 'INSERT INTO "${schema}"%'`,
        );
        expect(pid).toMatch(/^\d+$/);
        return pid;
      }, WAIT);
    const gone = (pid: string) =>
      vi.waitFor(
        () => expect(psql(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${pid}`)).toBe("0"),
        WAIT,
      );

    /** From here on, PostgreSQL stops inside the batch when it reaches this item, until `holder` ends. */
    async function holdBatchAt(index: number): Promise<void> {
      const lock = `hashtext('${schema}')`;
      psql(`
        CREATE FUNCTION "${schema}".hold() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(${lock}); RETURN NEW; END $$;
        CREATE TRIGGER hold BEFORE INSERT ON "${schema}".omega_work_queue_events FOR EACH ROW
          WHEN (NEW.event_type = 'expired' AND NEW.idempotency_key = '${KEYS[index]}')
          EXECUTE FUNCTION "${schema}".hold();`);
      holder = spawn(PSQL, psqlArguments(), { stdio: ["pipe", "pipe", "ignore"] });
      started.push(holder);
      holder.stdin?.write(`SELECT 'held' FROM pg_advisory_lock(${lock});\n`);
      if (holder.stdout) await once(holder.stdout, "data");
    }

    beforeEach(() => {
      schema = `omega_wq_batch_crash_${process.pid}_${Date.now().toString(36)}`;
      store = { connectionString, schema, psqlCommand: PSQL };
      seed(createWorkQueuePostgresEventStore(store));
    }, 60_000);
    afterEach(() => {
      // A failed case still holds its batch, and the batch holds the table that is dropped here.
      holder?.kill();
      psql(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }, 60_000);

    /** Kill the owner while PostgreSQL is at this item of its batch; answers the backend, which still runs the batch. */
    async function killOwnerAt(index: number): Promise<string> {
      await holdBatchAt(index);
      const owner = await startOwner(store);
      owner.sweep();
      const backend = await waitingBackend("advisory");
      owner.kill();
      expect(await owner.death()).toBe("SIGKILL");
      return backend;
    }
    async function expectNextOwnerSettlesAll(): Promise<void> {
      const successor = await startOwner(store);
      successor.sweep();
      const settled = await successor.settled();
      expectSettledOnce(events(), settled);
    }

    const POINTS = [
      { batch: "first", heldAt: 49, before: 0, after: 100 },
      { batch: "second", heldAt: 149, before: 100, after: 200 },
      { batch: "last", heldAt: 249, before: 200, after: 250 },
    ];

    it.each(POINTS)(
      "stores nothing of the $batch batch when its connection ends too, and the next owner settles every item once",
      async ({ heldAt, before }) => {
        const backend = await killOwnerAt(heldAt);
        psql(`SELECT pg_terminate_backend(${backend})`);
        await gone(backend);
        expect(expiredKeys(events())).toEqual(KEYS.slice(0, before));
        holder?.kill();
        await expectNextOwnerSettlesAll();
      },
      120_000,
    );

    it.each(POINTS)(
      "stores all of the $batch batch when PostgreSQL finishes it after the kill, and the next owner settles every item once",
      async ({ heldAt, before, after }) => {
        const backend = await killOwnerAt(heldAt);
        expect(expiredKeys(events())).toEqual(KEYS.slice(0, before));
        holder?.kill();
        await gone(backend);
        expect(expiredKeys(events())).toEqual(KEYS.slice(0, after));
        await expectNextOwnerSettlesAll();
      },
      120_000,
    );

    it("a standby that sweeps while the dead owner's batch still runs does not store that batch a second time", async () => {
      const standby = await startOwner(store);
      await killOwnerAt(149);
      standby.sweep();
      await waitingBackend("transactionid");
      holder?.kill();
      const settled = await standby.settled();
      expectSettledOnce(events(), settled);
    }, 120_000);
  },
);
