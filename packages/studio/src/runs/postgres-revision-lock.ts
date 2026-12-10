// The one lock every managed-revision gate on the Postgres store takes first: a transaction advisory lock keyed on the
// deployment. It stands where the SQLite store's BEGIN IMMEDIATE stands (the whole file's write lock, taken before any
// read): every gate of one deployment runs alone, in its own transaction, and reads what the previous gate committed. A
// write that also changes a run (its queue row, its owner) takes the same lock first, so the ledger and the run commit
// together or not at all. Gates of different deployments never wait on each other.

import { transaction, type PostgresPool, type Transact } from "./postgres-connection.js";

/** Takes the deployment's revision lock inside the caller's transaction; held until that transaction ends. */
export async function lockRevisionDeployment(sql: Transact, deploymentId: string): Promise<void> {
  await sql("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-revision:${deploymentId}`]);
}

/** One gate: a transaction that holds the deployment's revision lock before its first read. */
export function revisionGate<T>(pool: PostgresPool, operation: string, deploymentId: string, body: (sql: Transact) => Promise<T>): Promise<T> {
  return transaction(pool, operation, async (sql) => {
    await lockRevisionDeployment(sql, deploymentId);
    return body(sql);
  });
}
