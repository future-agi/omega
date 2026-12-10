// Several writers on one work queue: workers in separate processes that open the same SQLite file or the
// same PostgreSQL table. Each process replays the log once, so without a catch-up step a worker never sees
// work another process enqueued, and its first write collides on the event sequence and fails with a raw
// database error. These tests hold the contract: a collision refreshes the view and retries, a lease sees
// other processes' work, a duplicate key dedupes across handles, and N racing processes grant every job once.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  WorkQueueError,
  WorkQueueStaleLeaseError,
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  createWorkQueueSqliteEventStore,
  type WorkQueue,
  type WorkQueueEvent,
  type WorkQueueEventStore
} from "./harness-os/process-queue/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PG = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const dirs: string[] = [];
const spawned: ChildProcess[] = [];
const schemasToDrop: string[] = [];
afterAll(() => {
  spawned.forEach((proc) => { if (proc.exitCode === null) proc.kill("SIGKILL"); });
  for (const schema of schemasToDrop) {
    try { execFileSync(PSQL, [PG, "--command", `DROP SCHEMA IF EXISTS "${schema}" CASCADE`], { stdio: "ignore" }); } catch { /* best effort on a throwaway database */ }
  }
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function sqlitePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-wq-writers-"));
  dirs.push(dir);
  return join(dir, "queue.sqlite");
}

function handle(path: string, ids = "") {
  let n = 0;
  return createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({ databasePath: path }),
    mintItemId: () => `${ids}item-${(n += 1)}`,
    mintLeaseId: () => `${ids}lease-${(n += 1)}`,
    leaseVisibilityMs: 10_000
  });
}

const job = (key: string, extra: Record<string, unknown> = {}) => ({ idempotencyKey: key, kind: "job", payload: {}, ...extra });

describe("two queue handles on one SQLite log", () => {
  it("a handle that opened earlier leases work another handle enqueued after it opened", () => {
    const path = sqlitePath();
    const worker = handle(path, "w-");
    const producer = handle(path, "p-");
    expect(worker.lease("w", { now: 1 })).toBeUndefined();
    const { item } = producer.enqueue(job("late"), { now: 2 });
    const leased = worker.lease("w", { now: 3 });
    expect(leased?.item.id).toBe(item.id);
    expect(leased?.item.state).toBe("leased");
  });

  it("grants one job to exactly one of two handles, and the loser sees it taken", () => {
    const path = sqlitePath();
    const a = handle(path, "a-");
    const b = handle(path, "b-");
    a.enqueue(job("only"), { now: 1 });
    const fromA = a.lease("a", { now: 2 });
    const fromB = b.lease("b", { now: 2 });
    expect(fromA).toBeDefined();
    expect(fromB).toBeUndefined();
    expect(b.get(fromA!.item.id)?.state).toBe("leased");
  });

  it("dedupes a key another handle already enqueued instead of throwing a database error", () => {
    const path = sqlitePath();
    const a = handle(path, "a-");
    const b = handle(path, "b-");
    const first = a.enqueue(job("same"), { now: 1 });
    a.enqueue(job("other"), { now: 2 });
    const second = b.enqueue(job("same"), { now: 3 });
    expect(second.deduped).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(b.size()).toBe(2);
  });

  it("a stale handle's complete on a lease that expired and was re-leased elsewhere is a typed stale_lease", () => {
    const path = sqlitePath();
    const a = handle(path, "a-");
    const b = handle(path, "b-");
    a.enqueue(job("slow", { maxAttempts: 3 }), { now: 0 });
    const old = a.lease("a", { now: 1 })!;
    const again = b.lease("b", { now: 20_000 }); // past a's 10 s visibility: b sweeps and re-leases
    expect(again?.item.id).toBe(old.item.id);
    expect(again?.leaseId).not.toBe(old.leaseId);
    // a's clock still reads inside its visibility window, so only the shared log can tell it the lease moved.
    expect(() => a.complete(old.leaseId, { now: 2_000 })).toThrowError(WorkQueueStaleLeaseError);
    expect(b.complete(again!.leaseId, { now: 20_002 }).state).toBe("done");
    a.refresh();
    expect(a.get(old.item.id)?.state).toBe("done");
  });

  it("a scheduled job (notBefore) is leased by no handle early and by exactly one when due", () => {
    const path = sqlitePath();
    const a = handle(path, "a-");
    const b = handle(path, "b-");
    a.enqueue(job("later", { notBefore: 5_000 }), { now: 0 });
    expect(a.lease("a", { now: 4_999 })).toBeUndefined();
    expect(b.lease("b", { now: 4_999 })).toBeUndefined();
    const due = [a.lease("a", { now: 5_000 }), b.lease("b", { now: 5_000 })].filter((x) => x !== undefined);
    expect(due).toHaveLength(1);
  });

  it("refresh() brings in other handles' events and list() reflects them", () => {
    const path = sqlitePath();
    const a = handle(path, "a-");
    const b = handle(path, "b-");
    b.enqueue(job("x"), { now: 1 });
    b.enqueue(job("y"), { now: 2 });
    expect(a.list()).toHaveLength(0);
    a.refresh();
    expect(a.list().map((item) => item.idempotencyKey)).toEqual(["x", "y"]);
    expect(a.listEvents().map((event) => event.seq)).toEqual([0, 1]);
  });

  it("keeps one contiguous event sequence when handles alternate writes", () => {
    const path = sqlitePath();
    const queues = [handle(path, "a-"), handle(path, "b-"), handle(path, "c-")];
    for (let i = 0; i < 12; i += 1) queues[i % 3]!.enqueue(job(`k${i}`), { now: i });
    const fresh = handle(path, "z-");
    expect(fresh.listEvents().map((event) => event.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(fresh.size()).toBe(12);
  });
});

/** A store whose append always reports a sequence collision, standing in for a log other writers keep winning. */
function alwaysCollides(): WorkQueueEventStore & { appends: number; loads: number } {
  const store = {
    appends: 0,
    loads: 0,
    load: (): readonly WorkQueueEvent[] => { store.loads += 1; return []; },
    append: (): void => { store.appends += 1; throw new WorkQueueError("append_conflict", "another writer took this sequence"); }
  };
  return store;
}

describe("a shared store that implements only load and append", () => {
  it("catches a handle up through load() without re-applying events it already holds", () => {
    const log: WorkQueueEvent[] = [];
    const shared: WorkQueueEventStore = {
      load: () => [...log],
      append: (event) => {
        if (log.some((existing) => existing.seq === event.seq)) throw new WorkQueueError("append_conflict", "taken");
        log.push(event);
      }
    };
    const a = createWorkQueue({ eventStore: shared });
    const b = createWorkQueue({ eventStore: shared });
    a.enqueue(job("one"), { now: 1 });
    b.enqueue(job("two"), { now: 2 }); // collides at seq 1, catches up through load(), then appends
    a.enqueue(job("three"), { now: 3 });
    for (const queue of [a, b]) {
      queue.refresh();
      const seqs = queue.listEvents().map((event) => event.seq);
      expect(seqs).toEqual(seqs.map((_, i) => i));
      expect(queue.size()).toBe(3);
    }
    expect(log.map((event) => event.seq)).toEqual(log.map((_, i) => i));
  });
});

describe("append collisions", () => {
  it("retries a bounded number of times, then surfaces append_conflict instead of looping", () => {
    const store = alwaysCollides();
    const queue = createWorkQueue({ eventStore: store });
    let error: unknown;
    try { queue.enqueue(job("never")); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(WorkQueueError);
    expect((error as WorkQueueError).code).toBe("append_conflict");
    expect(store.appends).toBeGreaterThan(1);
    expect(store.appends).toBeLessThanOrEqual(100);
    expect(queue.size()).toBe(0);
  });

  it("does not retry or swallow any other store failure", () => {
    let appends = 0;
    const store: WorkQueueEventStore = { load: () => [], append: () => { appends += 1; throw new Error("disk full"); } };
    const queue = createWorkQueue({ eventStore: store });
    expect(() => queue.enqueue(job("x"))).toThrowError("disk full");
    expect(appends).toBe(1);
    expect(queue.size()).toBe(0);
  });

  it("refuses a corrupt event another writer appended, instead of applying it", () => {
    let corrupt = false;
    const good = createWorkQueue({});
    good.enqueue(job("seed"), { now: 0 });
    const seed = good.listEvents()[0]!;
    const store: WorkQueueEventStore = {
      load: () => (corrupt ? [seed, { not: "an event" } as unknown as WorkQueueEvent] : []),
      append: () => { corrupt = true; throw new WorkQueueError("append_conflict", "collision"); }
    };
    const queue = createWorkQueue({ eventStore: store });
    expect(() => queue.enqueue(job("x"))).toThrowError(expect.objectContaining({ code: "corrupt_event_log" }));
  });
});

type Backend = { name: string; moduleUrl: string; open: string };
const INDEX = pathToFileURL(join(HERE, "harness-os", "process-queue", "index.ts")).href;

const CHILD = `
import { existsSync } from "node:fs";
const q = await import(${JSON.stringify(INDEX)});
const env = process.env;
const store = env.WQ_BACKEND === "pg"
  ? q.createWorkQueuePostgresEventStore({ connectionString: env.WQ_PG, schema: env.WQ_SCHEMA, table: "writers", psqlCommand: env.WQ_PSQL })
  : q.createWorkQueueSqliteEventStore({ databasePath: env.WQ_DB, timeoutMs: 30000 });
const queue = q.createWorkQueue({ eventStore: store, leaseVisibilityMs: 600000 });
const writer = env.WQ_WRITER, total = Number(env.WQ_TOTAL), per = Number(env.WQ_PER);
process.stdout.write("READY\\n");
const parent = process.ppid, until = Date.now() + 60000;
while (!existsSync(env.WQ_GATE)) { if (process.ppid !== parent || Date.now() > until) process.exit(4); await new Promise((r) => setTimeout(r, 2)); }
for (let i = 0; i < per; i += 1) {
  queue.enqueue({ idempotencyKey: "shared-" + i, kind: "job", payload: {} });
  queue.enqueue({ idempotencyKey: "own-" + writer + "-" + i, kind: "job", payload: {} });
}
const mine = [];
const deadline = Date.now() + 120000;
for (;;) {
  const leased = queue.lease("writer-" + writer);
  if (leased) { queue.complete(leased.leaseId); mine.push(leased.item.id); continue; }
  queue.refresh();
  if (queue.size() === total && queue.list({ state: "done" }).length === total) break;
  if (Date.now() > deadline) { process.stderr.write("timed out waiting for the queue to drain\\n"); process.exit(3); }
  await new Promise((r) => setTimeout(r, 5));
}
process.stdout.write("LEASED " + JSON.stringify(mine) + "\\n");
queue.close?.();
`;

async function hammer(backend: "sqlite" | "pg", writers: number, per: number, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "omega-wq-hammer-"));
  dirs.push(dir);
  const gate = join(dir, "go");
  const total = per + writers * per;
  const children = Array.from({ length: writers }, (_, index) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CHILD], {
      cwd: resolve(HERE, ".."),
      env: { ...process.env, ...env, WQ_BACKEND: backend, WQ_GATE: gate, WQ_WRITER: String(index), WQ_TOTAL: String(total), WQ_PER: String(per) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    spawned.push(child);
    const io = { out: "", err: "" };
    child.stdout.on("data", (chunk) => { io.out += String(chunk); });
    child.stderr.on("data", (chunk) => { io.err += String(chunk); });
    return { io, exited: new Promise<number>((done) => child.on("close", (code) => done(code ?? -1))) };
  });
  const readyBy = Date.now() + 60_000;
  while (!children.every(({ io }) => io.out.includes("READY"))) {
    if (Date.now() > readyBy) throw new Error(`writers never got ready: ${JSON.stringify(children.map(({ io }) => io.err))}`);
    await new Promise((done) => setTimeout(done, 20));
  }
  writeFileSync(gate, "go");
  const codes = await Promise.all(children.map(({ exited }) => exited));
  expect(codes, JSON.stringify(children.map(({ io }) => io.err.trim()))).toEqual(Array.from({ length: writers }, () => 0));
  const leasedBy = children.map(({ io }) => JSON.parse(/LEASED (.*)/.exec(io.out)![1]!) as string[]);
  return { total, leasedBy };
}

function assertLogIsExactlyOnce(queue: WorkQueue, total: number, leasedBy: string[][]): void {
  const all = leasedBy.flat();
  expect(all).toHaveLength(total);
  expect(new Set(all).size).toBe(total); // no job granted to two writers
  expect(queue.size()).toBe(total); // duplicate keys deduped across processes
  expect(queue.list({ state: "done" })).toHaveLength(total);
  const events = queue.listEvents();
  expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => i)); // no gap, no duplicate
  for (const item of queue.list()) {
    const types = events.filter((event) => event.itemId === item.id).map((event) => event.type);
    expect(types, item.id).toEqual(["enqueued", "leased", "completed"]);
  }
}

describe("racing writer processes", () => {
  it("four processes on one SQLite file enqueue shared and private keys and drain them: every job exactly once", async () => {
    const db = sqlitePath();
    const { total, leasedBy } = await hammer("sqlite", 4, 6, { WQ_DB: db });
    assertLogIsExactlyOnce(handle(db, "check-"), total, leasedBy);
  }, 180_000);

  describe.skipIf(PG.length === 0)("on a real PostgreSQL server", () => {
    const pgQueue = (schema: string, table: string, ids: string) => {
      let n = 0;
      return createWorkQueue({
        eventStore: createWorkQueuePostgresEventStore({ connectionString: PG, schema, table, psqlCommand: PSQL }),
        mintItemId: () => `${ids}item-${(n += 1)}`,
        mintLeaseId: () => `${ids}lease-${(n += 1)}`,
        leaseVisibilityMs: 10_000
      });
    };

    it("two handles share a table: a late enqueue is leased by the other, a duplicate key dedupes, a scheduled job fires once", () => {
      const schema = `omega_wq_two_${process.pid}_${Date.now().toString(36)}`;
      schemasToDrop.push(schema);
      const a = pgQueue(schema, "t", "a-");
      const b = pgQueue(schema, "t", "b-");
      a.enqueue(job("k1"), { now: 1 });
      expect(b.enqueue(job("k1"), { now: 2 }).deduped).toBe(true);
      b.enqueue(job("later", { notBefore: 5_000 }), { now: 3 });
      expect(a.lease("a", { now: 4 })?.item.idempotencyKey).toBe("k1");
      expect(a.lease("a", { now: 4_999 })).toBeUndefined();
      const due = [a.lease("a", { now: 5_000 }), b.lease("b", { now: 5_000 })].filter((x) => x !== undefined);
      expect(due).toHaveLength(1);
      expect(due[0]?.item.idempotencyKey).toBe("later");
      a.refresh();
      b.refresh();
      const seqs = a.listEvents().map((event) => event.seq);
      expect(seqs).toEqual(seqs.map((_, i) => i));
      expect(b.listEvents().map((event) => event.seq)).toEqual(seqs);
      expect(seqs.length).toBeGreaterThanOrEqual(4);
    });

    it("six processes open a brand-new schema and table at the same instant without a catalog race", async () => {
      const schema = `omega_wq_open_${process.pid}_${Date.now().toString(36)}`;
      schemasToDrop.push(schema);
      const OPEN = `
        import { existsSync } from "node:fs";
        const q = await import(${JSON.stringify(INDEX)});
        process.stdout.write("READY\\n");
        const parent = process.ppid, until = Date.now() + 60000;
        while (!existsSync(process.env.WQ_GATE)) { if (process.ppid !== parent || Date.now() > until) process.exit(4); await new Promise((r) => setTimeout(r, 2)); }
        const store = q.createWorkQueuePostgresEventStore({ connectionString: process.env.WQ_PG, schema: process.env.WQ_SCHEMA, table: "fresh", psqlCommand: process.env.WQ_PSQL });
        store.close?.();
        process.stdout.write("OPENED\\n");`;
      const dir = mkdtempSync(join(tmpdir(), "omega-wq-pgopen-"));
      dirs.push(dir);
      const gate = join(dir, "go");
      const kids = Array.from({ length: 6 }, () => {
        const proc = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", OPEN], { cwd: resolve(HERE, ".."), env: { ...process.env, WQ_PG: PG, WQ_SCHEMA: schema, WQ_PSQL: PSQL, WQ_GATE: gate }, stdio: ["ignore", "pipe", "pipe"] });
        spawned.push(proc);
        const io = { out: "", err: "" };
        proc.stdout.on("data", (c) => { io.out += String(c); });
        proc.stderr.on("data", (c) => { io.err += String(c); });
        return { io, exited: new Promise<number>((done) => proc.on("close", (code) => done(code ?? -1))) };
      });
      const by = Date.now() + 60_000;
      while (!kids.every(({ io }) => io.out.includes("READY"))) {
        if (Date.now() > by) throw new Error("openers never got ready");
        await new Promise((done) => setTimeout(done, 20));
      }
      writeFileSync(gate, "go");
      const codes = await Promise.all(kids.map(({ exited }) => exited));
      expect(codes, JSON.stringify(kids.map(({ io }) => io.err.slice(0, 400)))).toEqual([0, 0, 0, 0, 0, 0]);
    }, 180_000);

    it("four processes on one table enqueue shared and private keys and drain them: every job exactly once", async () => {
      const schema = `omega_wq_writers_${process.pid}_${Date.now().toString(36)}`;
      schemasToDrop.push(schema);
      {
        const { total, leasedBy } = await hammer("pg", 4, 4, { WQ_PG: PG, WQ_SCHEMA: schema, WQ_PSQL: PSQL });
        const checker = createWorkQueue({ eventStore: createWorkQueuePostgresEventStore({ connectionString: PG, schema, table: "writers", psqlCommand: PSQL }) });
        assertLogIsExactlyOnce(checker, total, leasedBy);
      }
    }, 600_000);
  });
});
