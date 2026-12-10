// The ownership check core's owner-conditional save runs on the Postgres run records (core's
// PostgresWorkflowRunStore.saveIfOwned), the twin of guardRevisionOwnership (store/revision-ownership.ts). It runs on the
// save's own connection inside the save's transaction and passes only when the runtime key has a lease in phase
// active or draining that has not expired on the database clock, and the run's index row names that attempt and runtime.
// It takes the deployment's revision lock first and then the lease row FOR SHARE, so a lease revoke, renew or run claim of
// the same deployment waits for the save to finish, and the save never sees a lease that is ended a moment later.
// Any refusal, including a malformed owner, throws "Revision ownership lost" and reads nothing else.

import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { postgresSchemaName, type PostgresRows } from "./postgres-connection.js";
import { lockRevisionDeployment } from "./postgres-revision-lock.js";

/** The statement runner the guard needs: core hands it the save's connection. */
export interface PostgresGuardClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const LOST = "Revision ownership lost";

function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The guard for the run records of `schema`: its lease and run index tables are the ones it reads. */
export function postgresRevisionOwnershipGuard(schema: string): (client: PostgresGuardClient, id: string, expectedOwner: unknown) => Promise<void> {
  const name = postgresSchemaName(schema);
  const leases = `"${name}".studio_runtime_leases`;
  const runs = `"${name}".studio_runs`;
  return async (client, id, expectedOwner) => {
    const attempt = ownField(expectedOwner, "attempt");
    const given = ownField(expectedOwner, "runtime");
    if (typeof attempt !== "string" || given === null || typeof given !== "object") throw new Error(LOST);
    const runtime: RuntimeIdentity = Object.assign(Object.create(null), {
      deploymentId: ownField(given, "deploymentId"), revision: ownField(given, "revision"),
      runtimeId: ownField(given, "runtimeId"), incarnation: ownField(given, "incarnation")
    });
    let key: string | null;
    try {
      key = runtimeKey(runtime);
    } catch {
      throw new Error(LOST);
    }
    if (key === null) throw new Error(LOST);
    const sql = (text: string, values: readonly unknown[] = []): Promise<PostgresRows> =>
      client.query(text, [...values]).then((result) => ({ rows: result.rows, rowCount: result.rows.length }));
    await lockRevisionDeployment(sql, runtime.deploymentId);
    const live = await sql(`SELECT 1 FROM ${leases} WHERE identity = $1 AND phase IN ('active', 'draining')
      AND expires_at > (extract(epoch from clock_timestamp()) * 1000)::bigint FOR SHARE`, [key]);
    if (live.rows.length === 0) throw new Error(LOST);
    const owned = await sql(`SELECT 1 FROM ${runs} WHERE id = $1 AND owner_attempt = $2 AND owner_runtime = $3`, [id, attempt, key]);
    if (owned.rows.length === 0) throw new Error(LOST);
  };
}
