// The runtime lease seam (runs/runtime-leases.ts) on the Postgres store: the same studio_runtime_leases columns as the
// SQLite store (store/revision-ownership.ts), in the store's own schema, with the same statements and fences: one row
// per incarnation, a sequence every write must name and advances, expiry on the database clock, and an ended lease
// (expired or revoked) that can never be renewed. Each write is one statement, after the lease's deployment lock
// (runs/postgres-revision-lock.ts), taken first in the write's own transaction, so a gate of that deployment never
// reads a lease half-way through a change.

import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { NOW_MS, query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { lockRevisionDeployment } from "./postgres-revision-lock.js";
import { RUNTIME_LEASE_MAX_MS, RUNTIME_LEASE_MIN_MS, type StudioRuntimeLeases } from "./runtime-leases.js";

function integer(value: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER - 1): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("Invalid ownership integer");
}

function changed(count: number | null): void {
  if (count !== 1) throw new Error("Revision ownership lost");
}

export class PostgresStudioRuntimeLeases implements StudioRuntimeLeases {
  constructor(private readonly pool: PostgresPool) {}

  /** One write in its own transaction, the lease's deployment lock first. */
  private locked<T>(operation: string, identity: RuntimeIdentity, write: (sql: Transact) => Promise<T>): Promise<T> {
    return transaction(this.pool, operation, async (sql) => {
      await lockRevisionDeployment(sql, identity.deploymentId);
      return write(sql);
    });
  }

  async register(identity: RuntimeIdentity, milliseconds: number): Promise<number> {
    integer(milliseconds, RUNTIME_LEASE_MIN_MS, RUNTIME_LEASE_MAX_MS);
    await this.locked("register a runtime lease", identity, (sql) => sql(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
      VALUES ($1, $2, 1, ${NOW_MS} + $3, 'prepared')`, [runtimeKey(identity), identity.deploymentId, milliseconds]));
    return 1;
  }

  async renew(identity: RuntimeIdentity, sequence: number, milliseconds: number): Promise<number> {
    integer(sequence, 1);
    integer(milliseconds, RUNTIME_LEASE_MIN_MS, RUNTIME_LEASE_MAX_MS);
    changed((await this.locked("renew a runtime lease", identity, (sql) => sql(`UPDATE studio_runtime_leases SET sequence = sequence + 1, expires_at = ${NOW_MS} + $1
      WHERE identity = $2 AND sequence = $3 AND phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW_MS}`,
    [milliseconds, runtimeKey(identity), sequence]))).rowCount);
    return sequence + 1;
  }

  async isLive(identity: RuntimeIdentity): Promise<boolean | undefined> {
    const row = (await query(this.pool, "read a runtime lease", `SELECT phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW_MS} AS live
      FROM studio_runtime_leases WHERE identity = $1`, [runtimeKey(identity)])).rows[0];
    return row === undefined ? undefined : row.live === true;
  }

  async expire(identity: RuntimeIdentity, sequence: number): Promise<number> {
    integer(sequence, 1);
    changed((await this.locked("end a runtime lease", identity, (sql) => sql(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1
      WHERE identity = $1 AND sequence = $2 AND phase IN ('prepared', 'active', 'draining')`, [runtimeKey(identity), sequence]))).rowCount);
    return sequence + 1;
  }
}
