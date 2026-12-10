// The runtime lease seam (runs/runtime-leases.ts) on a SQLite store: the existing studio_runtime_leases rows, written
// through store/revision-ownership.ts's RevisionOwnership (register, renew, revoke) with the same statements, fences and
// database clock, and read with the same "live" rule its gates use (a lease is live until it expires or is revoked).

import { RevisionOwnership, runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import type { SqliteConnection } from "../store/sqlite.js";
import type { StudioRuntimeLeases } from "./runtime-leases.js";

const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/** Runs `body` now; its value or its throw is handed back as a promise. */
function now<T>(body: () => T): Promise<T> {
  try {
    return Promise.resolve(body());
  } catch (error) {
    return Promise.reject(error);
  }
}

export class SqliteStudioRuntimeLeases implements StudioRuntimeLeases {
  private readonly ownership: RevisionOwnership;

  constructor(private readonly db: SqliteConnection) {
    this.ownership = new RevisionOwnership(db);
  }

  register(identity: RuntimeIdentity, milliseconds: number): Promise<number> { return now(() => this.ownership.register(identity, milliseconds)); }
  renew(identity: RuntimeIdentity, sequence: number, milliseconds: number): Promise<number> {
    return now(() => this.ownership.renew(identity, sequence, milliseconds));
  }
  isLive(identity: RuntimeIdentity): Promise<boolean | undefined> { return now(() => this.isLiveSync(identity)); }
  /** isLive, answered inside the caller's SQLite write (StudioRunIndex.runtimeLeases): the same row and rule. */
  isLiveSync(identity: RuntimeIdentity): boolean | undefined {
    const row = this.db.prepare(`SELECT phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW} AS live
      FROM studio_runtime_leases WHERE identity = ?`).get(runtimeKey(identity));
    return row === undefined ? undefined : Number(row.live) === 1;
  }
  expire(identity: RuntimeIdentity, sequence: number): Promise<number> { return now(() => this.ownership.revoke(identity, sequence)); }
}
