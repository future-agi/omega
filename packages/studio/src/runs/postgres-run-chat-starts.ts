// Chat start reservations on the Postgres run store (chat/send.ts): a chat send, edit or retry reserves its thread for the
// time it takes to start the turn's run, so two sends never both start a turn on an idle thread. The SQLite store does it
// in one SQLite transaction over studio_chat_starts and the thread's run rows; this is that transaction on the database
// every replica shares:
// - the thread's lock, so replicas reserving one thread queue on it and each reads what the other just committed;
// - the thread's reservation row, alive while its holder is (its incarnation's lease, else the process probe), and the
//   thread's runs (studio_run_links with studio_runs): a running or queued run, or a run the caller holds in memory
//   (cancelling, owed a rollback), makes the thread busy;
// - the reservation row itself, written in the same transaction, so a refused reservation changes nothing.
// A managed owner (a claim that names its runtime) reserves under the current-admission revision gate, so the row is
// written only while its revision is the deployment's admitted one with a live lease; a legacy owner takes the thread's
// lock alone. The release is the holder's own row only, in the revision lock for a managed holder.

import { copyRuntimeIdentity, runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { NOW_MS, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { studioRunOwnerAlive } from "./interrupted-recovery.js";
import { revisionGate } from "./postgres-revision-lock.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import type { StudioChatStartClaim, StudioChatStarts } from "./run-store-records.js";

const LIVE_LEASE = `phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW_MS}`;

/** The thread's lock for the rest of the transaction: reservations of one thread run one at a time. */
function lockThread(sql: Transact, threadId: string): Promise<unknown> {
  return sql("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-chat-start:${threadId}`]);
}

/** lockThread without waiting: false when another transaction holds the thread. */
export async function tryLockThread(sql: Transact, threadId: string): Promise<boolean> {
  return (await sql("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS held", [`omega-studio-chat-start:${threadId}`])).rows[0]?.held === true;
}

/** This handle's in-memory key for a (thread, server) hold: each string encoded on its own (escaped, so the pair is unambiguous). */
function holdKey(threadId: string, server: string): string {
  return `${JSON.stringify(threadId)}\n${JSON.stringify(server)}`;
}

/** A column of a row, read as an own field (a row is the database's data, never trusted to have a clean prototype chain). */
function column(row: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(row, name) ? row[name] : undefined;
}

/** Whether the reservation row's holder is alive: its incarnation's lease says so; without one, the process probe does. */
async function holderAlive(sql: Transact, row: Record<string, unknown>): Promise<boolean> {
  const given = column(row, "incarnation");
  const incarnation = typeof given === "string" ? given : undefined;
  const lease = incarnation === undefined ? undefined
    : (await sql(`SELECT ${LIVE_LEASE} AS live FROM studio_runtime_leases WHERE identity = $1`, [incarnation])).rows[0];
  return studioRunOwnerAlive({ pid: Number(column(row, "pid")), server: String(column(row, "server")) }, lease === undefined ? undefined : column(lease, "live") === true);
}

/** Whether a server that is alive is sending a message to the thread, read under the caller's hold on it (lockThread). */
export async function chatStartHeld(sql: Transact, threadId: string): Promise<boolean> {
  const held = (await sql("SELECT pid, server, incarnation FROM studio_chat_starts WHERE thread_id = $1", [threadId])).rows[0];
  return held !== undefined && await holderAlive(sql, held);
}

/** The thread's runs in start order, each with the status its row holds (null: no run row, as a run linked from another store). */
async function runsOf(sql: Transact, threadId: string): Promise<Array<{ readonly runId: string; readonly status: string | null }>> {
  return (await sql(`SELECT l.run_id, r.status FROM studio_run_links l LEFT JOIN studio_runs r ON r.id = l.run_id
    WHERE l.thread_id = $1 ORDER BY l.seq ASC`, [threadId])).rows.map((row) => {
    const status = column(row, "status");
    return { runId: String(column(row, "run_id")), status: typeof status === "string" ? status : null };
  });
}

/** The reservation, on the caller's transaction (its own, or the revision gate's): false when the thread is busy. */
async function reserveOn(
  sql: Transact, claim: StudioChatStartClaim, heldLocally: ((runId: string) => boolean) | undefined, key: string | null, leftBehind: (server: string) => boolean
): Promise<boolean> {
  await lockThread(sql, claim.threadId);
  const held = (await sql("SELECT pid, server, incarnation FROM studio_chat_starts WHERE thread_id = $1", [claim.threadId])).rows[0];
  // A row of a server this handle reserved for, that holds nothing now (its release never reached the database), is no one's.
  if (held !== undefined && !leftBehind(String(column(held, "server"))) && await holderAlive(sql, held)) return false;
  for (const { runId, status } of await runsOf(sql, claim.threadId)) {
    if (heldLocally?.(runId) === true || status === "running" || status === "queued") return false;
  }
  await sql(`INSERT INTO studio_chat_starts (thread_id, pid, server, incarnation) VALUES ($1, $2, $3, $4)
    ON CONFLICT (thread_id) DO UPDATE SET pid = excluded.pid, server = excluded.server, incarnation = excluded.incarnation`,
  [claim.threadId, claim.pid, claim.server, key]);
  return true;
}

export class PostgresStudioChatStarts implements StudioChatStarts {
  private readonly ownership: PostgresRevisionOwnership;
  /** The reservations this handle holds now (server and thread): a release that failed leaves a row naming a live server that holds nothing. */
  private readonly holding = new Set<string>();

  constructor(private readonly pool: PostgresPool) {
    this.ownership = new PostgresRevisionOwnership(pool);
  }

  async reserve(claim: StudioChatStartClaim, heldLocally?: (runId: string) => boolean): Promise<boolean> {
    if (!Number.isSafeInteger(claim.pid)) throw new Error("A chat start names the process that holds it.");
    // The managed owner's identity is what its reservation's liveness is read from; a legacy owner's is its replica incarnation.
    const runtime = claim.runtime === undefined ? undefined : copyRuntimeIdentity(claim.runtime);
    const key = runtimeKey(runtime ?? claim.incarnation);
    // Whether this server already holds the thread is read before this start takes its own place, so a start never mistakes itself for the holder.
    const mine = holdKey(claim.threadId, claim.server);
    const first = !this.holding.has(mine);
    // A server's name is its own: a row naming this server while it holds nothing is one its failed release left behind.
    const leftBehind = (server: string) => first && server === claim.server;
    const write = (sql: Transact) => reserveOn(sql, claim, heldLocally, key, leftBehind);
    this.holding.add(mine);
    let reserved = false;
    try {
      reserved = await (runtime === undefined ? transaction(this.pool, "reserve a chat start", write) : this.ownership.withCurrentAdmission(runtime, write));
      return reserved;
    } finally {
      if (!reserved && first) this.holding.delete(mine);
    }
  }

  async release(threadId: string, server: string, runtime?: RuntimeIdentity): Promise<void> {
    // Forgotten first: a delete that fails must not leave this handle believing it still holds the thread.
    this.holding.delete(holdKey(threadId, server));
    const remove = async (sql: Transact) => { await sql("DELETE FROM studio_chat_starts WHERE thread_id = $1 AND server = $2", [threadId, server]); };
    if (runtime === undefined) await transaction(this.pool, "release a chat start", remove);
    else await revisionGate(this.pool, "release a chat start", copyRuntimeIdentity(runtime).deploymentId, remove);
  }
}
