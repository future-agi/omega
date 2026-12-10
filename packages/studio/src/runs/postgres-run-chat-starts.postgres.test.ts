// Chat start reservations on the Postgres run store: a chat send, edit or retry reserves its turn in ONE transaction that
// reads the thread's running or queued runs and writes the studio_chat_starts row, so two replicas on one database never
// both start a turn on an idle thread. A managed owner's reservation is the current-admission revision gate. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database; the URL is never printed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";
import { registerLiveStudioServer } from "./interrupted-recovery.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const NOW = "2026-11-20T00:00:00.000Z";
const workflow = { id: "chat-flow", name: "Chat flow", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-chat", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;
const replica = (name: string): RuntimeIdentity => ({ deploymentId: "studio-replicas", revision: 1, runtimeId: name, incarnation: `incarnation-${name}` });

describe.skipIf(url === undefined || url === "")("chat start reservations on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: Array<() => void | Promise<unknown>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** `handles` stores on one schema (two replicas on one database), and a pool for direct reads and writes. */
  async function open(label: string, handles = 1) {
    const schema = `omega_chat_starts_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const stores: PostgresStudioRunStore[] = [];
    for (let index = 0; index < handles; index += 1) {
      const store = await createPostgresStudioRunStore(url!, { schema, max: 3 });
      cleanups.push(() => store.close());
      stores.push(store);
    }
    const pool: PostgresPool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    return { stores, pool };
  }
  async function admit(pool: PostgresPool, revision: number, generation: number) {
    await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
      VALUES ($1, 'dep-chat', 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000, 'prepared')`, [key(revision)]);
    await transaction(pool, "admit", async (sql) => {
      const current = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = 'dep-chat'")).rows[0];
      await sql("INSERT INTO studio_admission_ledger VALUES ('dep-chat', $1, NULL, $2, $3, NULL, NULL)", [generation + 1, key(revision), current?.identity ?? null]);
      if (current === undefined) await sql("INSERT INTO studio_admission VALUES ('dep-chat', $1, $2)", [generation + 1, key(revision)]);
      else await sql("UPDATE studio_admission SET generation = $1, identity = $2 WHERE deployment_id = 'dep-chat'", [generation + 1, key(revision)]);
      await sql("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = 'dep-chat' AND phase = 'active'");
      await sql("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(revision)]);
    });
  }
  const endLease = (pool: PostgresPool, revision: number) => pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(revision)]);
  const starts = async (pool: PostgresPool) => (await pool.query("SELECT thread_id, server FROM studio_chat_starts ORDER BY thread_id")).rows;
  const live = (server: string) => { cleanups.push(registerLiveStudioServer(server)); };

  async function thread(store: PostgresStudioRunStore, id: string) {
    await store.threads.create({ id, entryId: "helper", name: id, metadata: {}, createdAt: NOW, updatedAt: NOW });
  }
  /** A run of the thread in Postgres: `running` with an owner, `queued` without one. */
  async function run(store: PostgresStudioRunStore, threadId: string, runId: string, status: "running" | "queued") {
    if (status === "queued") await store.index.queue({ id: runId, workflowId: workflow.id, createdAt: NOW, workflow, input: { input: {} } });
    else {
      await store.index.start({
        id: runId, workflowId: workflow.id, traceId: "", executionId: runId, createdAt: NOW, startedAt: NOW, workflow, input: { input: {} }, steps: [], checkpoints: []
      }, { pid: process.pid, server: "owner-server", attempt: `attempt-${runId}` });
    }
    await store.threads.link({ runId, threadId, entryId: "helper", createdAt: NOW });
  }

  it("a chat start is reserved by one claimant at a time, across two handles on one database", async () => {
    const { stores: [first, second], pool } = await open("one_at_a_time", 2);
    live("server-one"); live("server-two");
    await thread(first!, "thread-a");
    await thread(first!, "thread-b");
    expect(await first!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-one" })).toBe(true);
    // The other replica meets the first one's reservation, and takes none of its own on that thread.
    expect(await second!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-two" })).toBe(false);
    expect(await starts(pool)).toEqual([{ thread_id: "thread-a", server: "server-one" }]);
    // Another thread is not held by it.
    expect(await second!.chatStarts.reserve({ threadId: "thread-b", pid: process.pid, server: "server-two" })).toBe(true);
    await first!.chatStarts.release("thread-a", "server-one");
    expect(await second!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-two" })).toBe(true);
  });

  it("concurrent reservations of one thread from two handles reserve exactly one", async () => {
    const { stores: [first, second] } = await open("concurrent", 2);
    live("server-one"); live("server-two");
    await thread(first!, "thread-a");
    const results = await Promise.all([
      first!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-one" }),
      second!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-two" })
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("a reservation is refused while the thread has a running or queued run in Postgres, and taken once the run ended", async () => {
    const { stores: [first, second], pool } = await open("busy", 2);
    live("server-one");
    await thread(first!, "thread-running");
    await thread(first!, "thread-queued");
    await run(first!, "thread-running", "run-running", "running");
    await run(first!, "thread-queued", "run-queued", "queued");
    const claim = (threadId: string) => ({ threadId, pid: process.pid, server: "server-one" });
    // Read from another handle: the runs are in the database, not in this handle.
    expect(await second!.chatStarts.reserve(claim("thread-running"))).toBe(false);
    expect(await second!.chatStarts.reserve(claim("thread-queued"))).toBe(false);
    expect(await starts(pool)).toEqual([]);
    await pool.query("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run-running'");
    await pool.query("UPDATE studio_runs SET status = 'cancelled' WHERE id = 'run-queued'");
    expect(await second!.chatStarts.reserve(claim("thread-running"))).toBe(true);
    expect(await second!.chatStarts.reserve(claim("thread-queued"))).toBe(true);
  });

  it("a run this server holds in memory makes the thread busy even when its row says it ended", async () => {
    const { stores: [store], pool } = await open("local_busy");
    live("server-one");
    await thread(store!, "thread-a");
    await run(store!, "thread-a", "run-local", "running");
    await pool.query("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run-local'");
    const claim = { threadId: "thread-a", pid: process.pid, server: "server-one" };
    expect(await store!.chatStarts.reserve(claim, (runId) => runId === "run-local")).toBe(false);
    expect(await starts(pool)).toEqual([]);
    expect(await store!.chatStarts.reserve(claim, () => false)).toBe(true);
  });

  it("a reservation whose claimant's lease ended is replaced, and one whose lease is live is kept", async () => {
    const { stores: [first, second], pool } = await open("liveness", 2);
    await thread(first!, "thread-a");
    const holder = replica("holder"), taker = replica("taker");
    await first!.index.leases.register(holder, 60_000);
    await first!.index.leases.register(taker, 60_000);
    expect(await first!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "holder", incarnation: holder })).toBe(true);
    // The holder's lease is live: its start is in progress, whatever process it is.
    expect(await second!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "taker", incarnation: taker })).toBe(false);
    await pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [runtimeKey(holder)]);
    expect(await second!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "taker", incarnation: taker })).toBe(true);
    expect(await starts(pool)).toEqual([{ thread_id: "thread-a", server: "taker" }]);
  });

  it("a release frees only the releasing server's reservation", async () => {
    const { stores: [store], pool } = await open("release");
    live("server-one"); live("server-two");
    await thread(store!, "thread-a");
    expect(await store!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-one" })).toBe(true);
    await store!.chatStarts.release("thread-a", "server-two");
    expect(await starts(pool)).toEqual([{ thread_id: "thread-a", server: "server-one" }]);
    await store!.chatStarts.release("thread-a", "server-one");
    expect(await starts(pool)).toEqual([]);
  });

  it("a reservation this handle's server left behind (its release failed) is replaced by that server's next start, while a held one is kept", async () => {
    const { stores: [store, other], pool } = await open("left_behind", 2);
    live("server-one"); live("server-two");
    await thread(store!, "thread-a");
    const claim = { threadId: "thread-a", pid: process.pid, server: "server-one" };
    expect(await store!.chatStarts.reserve(claim)).toBe(true);
    // Held: a second start from the same server is refused, as is one from another server.
    expect(await store!.chatStarts.reserve(claim)).toBe(false);
    expect(await other!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-two" })).toBe(false);
    // The holder finished its start but the release never reached the database: the row stays, naming a live server.
    await store!.chatStarts.release("thread-a", "server-one");
    await pool.query("INSERT INTO studio_chat_starts (thread_id, pid, server) VALUES ('thread-a', $1, 'server-one')", [process.pid]);
    // That server holds nothing now, so its next start takes the thread; another server's handle cannot know that and waits.
    expect(await other!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-two" })).toBe(false);
    expect(await store!.chatStarts.reserve(claim)).toBe(true);
    expect(await starts(pool)).toEqual([{ thread_id: "thread-a", server: "server-one" }]);
  });

  it("a managed revision's chat start writes under its revision gate; with its lease gone it reserves nothing", async () => {
    const { stores: [store], pool } = await open("gated");
    await admit(pool, 1, 0);
    await thread(store!, "thread-a");
    const gate = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const claim = { threadId: "thread-a", pid: process.pid, server: "managed-server", runtime: runtime(1) };
    expect(await store!.chatStarts.reserve(claim)).toBe(true);
    // The reservation is the current-admission gate's write: one gate, the row inside it.
    expect(gate).toHaveBeenCalledTimes(1);
    expect(await starts(pool)).toEqual([{ thread_id: "thread-a", server: "managed-server" }]);
    expect((await pool.query("SELECT incarnation FROM studio_chat_starts WHERE thread_id = 'thread-a'")).rows[0]?.incarnation).toBe(key(1));
    await store!.chatStarts.release("thread-a", "managed-server");

    await endLease(pool, 1);
    await expect(store!.chatStarts.reserve(claim)).rejects.toThrow("Revision ownership lost");
    expect(await starts(pool)).toEqual([]);
  });

  it("a managed revision that is no longer its deployment's current admission reserves nothing", async () => {
    const { stores: [store], pool } = await open("superseded");
    await admit(pool, 1, 0);
    await admit(pool, 2, 1);
    await thread(store!, "thread-a");
    await expect(store!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "managed-server", runtime: runtime(1) })).rejects.toThrow("Revision ownership lost");
    expect(await starts(pool)).toEqual([]);
    expect(await store!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "managed-server", runtime: runtime(2) })).toBe(true);
  });

  it("a chat start without a runtime takes no revision gate", async () => {
    const { stores: [store] } = await open("legacy");
    live("server-one");
    await thread(store!, "thread-a");
    const gate = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    expect(await store!.chatStarts.reserve({ threadId: "thread-a", pid: process.pid, server: "server-one" })).toBe(true);
    expect(gate).not.toHaveBeenCalled();
  });
});
