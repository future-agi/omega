// Revision gates on the Postgres run store against concurrent run and lease writes: two pools on one schema, real
// concurrency. The rule: every write that can invalidate a revision gate's predicate for a managed runtime (a run insert,
// claim or end, a lease register, renew or revoke, an admission row) takes the deployment's revision lock FIRST, before any
// row lock or per-run lock. A case holds one transaction open on one pool (BEGIN, take the lock, do its first statement,
// then wait on a promise), drives the other pool, then releases the first. Each case runs 20 iterations, so an ordering
// flake shows. Runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the suite is reported skipped.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { openPostgresPool, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { readRevisionDrain } from "./postgres-revision-drain.js";
import { lockRevisionDeployment } from "./postgres-revision-lock.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";
import { StudioRunOwnershipLost, type StudioRunOwner } from "./run-index.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const ITERATIONS = 20;
const at = "2026-11-15T00:00:00.000Z";
const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = { id: "interleave-flow", name: "Interleave flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const schema = `omega_interleave_${String(process.pid)}`;

type RevisionOwner = StudioRunOwner & { readonly runtime: RuntimeIdentity };
const runtimeFor = (deploymentId: string): RuntimeIdentity => ({ deploymentId, revision: 1, runtimeId: "interleave-runtime", incarnation: "boot-1" });
const ownerFor = (deploymentId: string): RevisionOwner => ({ pid: process.pid, server: "interleave-server", attempt: "interleave-attempt", runtime: runtimeFor(deploymentId) });
const start = (id: string) => ({
  id, workflowId: workflow.id, traceId, executionId: id, createdAt: at, startedAt: at,
  workflow, input: { input: "fixture" }, steps: [], checkpoints: []
});
const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

interface Held { readonly ready: Promise<void>; release(): Promise<void>; }
/** One transaction on `pool`: takes the deployment lock, runs `first`, then stays open until `release()` commits it. */
function hold(pool: PostgresPool, deploymentId: string, first: (sql: Transact) => Promise<void> = () => Promise.resolve()): Held {
  let open!: () => void, close!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  const gate = new Promise<void>((resolve) => { close = resolve; });
  const done = transaction(pool, "hold a revision gate", async (sql) => {
    await lockRevisionDeployment(sql, deploymentId);
    await first(sql);
    open();
    await gate;
  });
  // A failure before `ready` must not hang the case.
  void done.catch(() => open());
  return { ready, release: async () => { close(); await done; } };
}

/** How many backends wait for this deployment's advisory lock. */
async function waiting(pool: PostgresPool, deploymentId: string): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::integer AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
    AND ((classid::bigint << 32) | objid::bigint) = hashtext($1)::bigint`, [`omega-studio-revision:${deploymentId}`]);
  return Number(rows[0]?.n);
}
/** Polls until `count` backends wait for the lock, for at most `milliseconds`; the count seen. */
async function waitForWaiters(pool: PostgresPool, deploymentId: string, count: number, milliseconds = 1_500): Promise<number> {
  let seen = 0;
  for (let waited = 0; waited <= milliseconds; waited += 20) {
    seen = await waiting(pool, deploymentId);
    if (seen >= count) return seen;
    await pause(20);
  }
  return seen;
}
const settled = <T>(promise: Promise<T>): { readonly done: () => boolean } => {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  return { done: () => done };
};
/** The outcome of a promise as a value, so a case can compare the settled results of two racing calls. */
const outcome = <T>(promise: Promise<T>): Promise<{ readonly value: T } | { readonly error: unknown }> =>
  promise.then((value) => ({ value }), (error: unknown) => ({ error }));

type Tickets = {
  closeRevisionBarrier(pool: PostgresPool, given: { deploymentId: string; switchId: string; expectedGeneration: number; oldRuntime: RuntimeIdentity }): Promise<{ closed: boolean; pendingTickets?: number }>;
  consumeAdmissionTicket(pool: PostgresPool, given: { deploymentId: string; requestId: string; work: Record<string, unknown> }): Promise<{ consumed: boolean; reason?: string }>;
  completeRevisionBarrier(pool: PostgresPool, given: { deploymentId: string; switchId: string }): Promise<{ state: string; pendingTickets?: number }>;
};
/** The Postgres ticket module, read through a getter so a missing export is an assertion failure, not a collection error. */
async function tickets(): Promise<Tickets> {
  const specifier = "./postgres-revision-tickets.js";
  const module: unknown = await import(/* @vite-ignore */ specifier).catch(() => ({}));
  for (const name of ["closeRevisionBarrier", "consumeAdmissionTicket", "completeRevisionBarrier"]) {
    expect(typeof Reflect.get(module as object, name), `./postgres-revision-tickets.js must export ${name} over the Postgres run store`).toBe("function");
  }
  return module as Tickets;
}

describe.skipIf(url === undefined || url === "")("revision gates against concurrent run and lease writes (OMEGA_TEST_POSTGRES_URL)", () => {
  let a: PostgresStudioRunStore, b: PostgresStudioRunStore;
  let poolA: PostgresPool, poolB: PostgresPool, poolGate: PostgresPool;
  beforeAll(async () => {
    a = await createPostgresStudioRunStore(url!, { schema, max: 6 });
    b = await createPostgresStudioRunStore(url!, { schema, max: 6 });
    poolA = await openPostgresPool(url!, schema, 6);
    poolB = await openPostgresPool(url!, schema, 6);
    poolGate = await openPostgresPool(url!, schema, 6);
  });
  afterAll(async () => {
    await Promise.allSettled([a.close(), b.close(), poolA.end(), poolB.end(), poolGate.end()]);
    await dropPostgresStudioRunStoreSchema(url!, schema);
  });

  /** A live lease in `phase` for `runtime`, through the lease seam and then the phase the case needs. */
  async function lease(runtime: RuntimeIdentity, phase = "active"): Promise<void> {
    expect(await a.index.leases.register(runtime, 300_000)).toBe(1);
    await poolA.query("UPDATE studio_runtime_leases SET phase = $1 WHERE identity = $2", [phase, runtimeKey(runtime)]);
  }

  it("drain never reads complete while a queued managed run's insert is in flight (postgres)", async () => {
    for (let index = 0; index < ITERATIONS; index += 1) {
      const deploymentId = `drain-deployment-${String(index)}`, runId = `drain-run-${String(index)}`;
      const runtime = runtimeFor(deploymentId), key = runtimeKey(runtime)!;
      await lease(runtime);
      // A: the run row and its accepted-work row, written under the deployment lock, not yet committed.
      const inserting = hold(poolA, deploymentId, async (sql) => {
        await sql(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
          VALUES ($1, $2, 'queued', 0, '', $3, $3, $3, $4, $5, '[]', '[]')`, [runId, workflow.id, at, JSON.stringify(workflow), JSON.stringify({ input: "fixture" })]);
        await sql(`INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, request_json, revision_digest, accepted_at, state)
          VALUES ($1, $2, $3, 1, 'attempt-1', '{}', 'digest', (extract(epoch from clock_timestamp()) * 1000)::bigint, 'queued')`, [deploymentId, runId, key]);
      });
      await inserting.ready;
      // B: the drain read for the same runtime must wait for A's gate, not read the ledger before the insert commits.
      const read = readRevisionDrain(poolB, deploymentId, runtime);
      const reading = settled(read);
      expect(await waitForWaiters(poolGate, deploymentId, 1), `iteration ${String(index)}: the drain read must wait for the deployment lock`).toBe(1);
      expect(reading.done(), `iteration ${String(index)}: the drain read returned while the insert was in flight`).toBe(false);
      await inserting.release();
      const state = await read;
      expect(state.complete, `iteration ${String(index)}: a drain with queued work is never complete`).toBe(false);
      expect(state.work, `iteration ${String(index)}`).toEqual([runId]);
    }
  }, 120_000);

  it("the barrier close and a pre-issued ticket's consume serialize: the ticket is consumed exactly once and counted pending only if the close ran first (postgres)", async () => {
    const { closeRevisionBarrier, consumeAdmissionTicket, completeRevisionBarrier } = await tickets();
    for (let index = 0; index < ITERATIONS; index += 1) {
      const deploymentId = `cutover-deployment-${String(index)}`, runId = `cutover-run-${String(index)}`;
      const runtime = runtimeFor(deploymentId), key = runtimeKey(runtime)!;
      await lease(runtime);
      await poolA.query(`INSERT INTO studio_admission_ledger (deployment_id, generation, operation_id, identity) VALUES ($1, 1, $2, $3)`, [deploymentId, `operation-${String(index)}`, key]);
      await poolA.query("INSERT INTO studio_admission (deployment_id, generation, identity) VALUES ($1, 1, $2)", [deploymentId, key]);
      await poolA.query(`INSERT INTO studio_admission_tickets (deployment_id, request_id, switch_generation, runtime_identity, state, created_at, deadline_at)
        VALUES ($1, 'request-1', 1, $2, 'pending', (extract(epoch from clock_timestamp()) * 1000)::bigint, (extract(epoch from clock_timestamp()) * 1000)::bigint + 30000)`, [deploymentId, key]);
      const close = () => closeRevisionBarrier(poolA, { deploymentId, switchId: "switch-1", expectedGeneration: 1, oldRuntime: runtime });
      const consume = () => consumeAdmissionTicket(poolB, { deploymentId, requestId: "request-1",
        work: { runId, attemptId: "attempt-1", request: {}, revisionDigest: "digest" } });
      // Both calls queue behind one open gate, in an order that alternates by iteration; the release lets them through.
      const gate = hold(poolGate, deploymentId);
      await gate.ready;
      const order = index % 2 === 0 ? [close, consume] : [consume, close];
      const racing: Array<Promise<unknown>> = [];
      for (const [position, call] of order.entries()) {
        racing.push(outcome(call()));
        expect(await waitForWaiters(poolGate, deploymentId, position + 1), `iteration ${String(index)}: both gates must wait for the deployment lock`).toBe(position + 1);
      }
      await gate.release();
      const results = await Promise.all(racing);
      const closed = (results[order.indexOf(close)] as { value?: { closed: boolean; pendingTickets?: number } }).value;
      const consumed = (results[order.indexOf(consume)] as { value?: { consumed: boolean } }).value;
      expect(closed?.closed, `iteration ${String(index)}: the barrier closes against its exact generation`).toBe(true);
      const work = (await poolA.query("SELECT 1 FROM studio_revision_work WHERE run_id = $1", [runId])).rows.length;
      const completion = await completeRevisionBarrier(poolA, { deploymentId, switchId: "switch-1" });
      // The SQLite contract (store/revision-tickets.ts): the barrier closes ticket ISSUANCE; a ticket issued before it is still
      // honoured, and completion waits for it. Under the deployment lock the two run one after the other: never lost, never twice.
      expect(consumed?.consumed, `iteration ${String(index)}: a pre-issued ticket is consumed whichever ran first`).toBe(true);
      expect(work, `iteration ${String(index)}: exactly one accepted-work row`).toBe(1);
      expect(closed?.pendingTickets, `iteration ${String(index)}: the close counts the ticket only if it ran first`).toBe(order[0] === close ? 1 : 0);
      expect(completion.state, `iteration ${String(index)}: once both committed, nothing is pending`).toBe("ready");
      const states = (await poolA.query("SELECT state FROM studio_admission_tickets WHERE deployment_id = $1", [deploymentId])).rows.map((r) => r.state);
      expect(states).toEqual(["consumed"]);
    }
  }, 120_000);

  it("a lease revoke and an owned settle never both commit (postgres)", async () => {
    for (let index = 0; index < ITERATIONS; index += 1) {
      const deploymentId = `settle-deployment-${String(index)}`, runId = `settle-run-${String(index)}`;
      const owner = ownerFor(deploymentId);
      await lease(owner.runtime);
      await a.index.start(start(runId), owner);
      const progress = { steps: [], checkpoints: [], at };
      // Both writes arrive while the deployment lock is held, one after the other; the order alternates by iteration.
      const gate = hold(poolGate, deploymentId);
      await gate.ready;
      const revoke = () => a.index.leases.expire(owner.runtime, 1);
      const settle = () => b.index.settle(runId, owner, "succeeded", progress);
      const settleFirst = index % 2 === 0;
      const order = settleFirst ? [settle, revoke] : [revoke, settle];
      const racing: Array<Promise<{ readonly value: unknown } | { readonly error: unknown }>> = [];
      let lockFirst = true;
      for (const [position, call] of order.entries()) {
        racing.push(outcome(call()));
        // A write that takes the deployment lock first waits here; one that does not has already finished or is not waiting.
        const seen = await waitForWaiters(poolGate, deploymentId, position + 1, 400);
        lockFirst = lockFirst && seen === position + 1;
      }
      await gate.release();
      const results = await Promise.all(racing);
      const [first, second] = results;
      expect("value" in first!, `iteration ${String(index)}: the write that took the lock first commits`).toBe(true);
      const row = (await poolA.query("SELECT status, owner_attempt FROM studio_runs WHERE id = $1", [runId])).rows[0];
      const phase = (await poolA.query("SELECT phase FROM studio_runtime_leases WHERE identity = $1", [runtimeKey(owner.runtime)])).rows[0]?.phase;
      if (settleFirst) {
        // The settle committed first, then the revoke.
        expect("value" in second!, `iteration ${String(index)}: the revoke after a committed settle succeeds`).toBe(true);
        expect(row).toEqual({ status: "succeeded", owner_attempt: null });
      } else {
        // The revoke won: the settle is refused and the run stays owned by its attempt, never ended behind a revoked lease.
        expect("error" in second! && second.error instanceof StudioRunOwnershipLost, `iteration ${String(index)}: a settle after the revoke is refused with StudioRunOwnershipLost`).toBe(true);
        expect(row).toEqual({ status: "running", owner_attempt: owner.attempt });
      }
      expect(phase).toBe("revoked");
      expect(lockFirst, `iteration ${String(index)}: the revoke and the settle each take the deployment lock before anything else`).toBe(true);
    }
  }, 120_000);
});
