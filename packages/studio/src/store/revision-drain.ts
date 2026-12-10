import { runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";
import { requireRevisionOverlap } from "./revision-work.js";
import { changes, sqliteTransaction, type SqliteConnection } from "./sqlite.js";

// Durable drain obligations and sidecar eligibility. An old runtime's drain is complete only when the shared
// SQLite file, read in one transaction, shows nothing of it left; an idle HTTP front proves nothing. State a runtime keeps
// outside that file (sidecars) is not covered by its fencing, so a runtime declaring one is refused overlap. Nothing here is
// reached unless revision overlap is on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off); creating the tables alone changes no behavior.
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const KINDS: readonly string[] = ["notice", "continuation", "cleanup"];
const ENDED = "('succeeded', 'failed', 'refused', 'cancelled')", RESUMABLE = "('paused', 'interrupted', 'waiting')";
/** Sidecars (state outside the main file: control = the deployment stop file, trace, file stores, mcp continuation stores) whose
 * writes the main-file fencing covers. None is yet; an unknown name is never qualified. */
export const QUALIFIED_SIDECARS: ReadonlySet<string> = new Set<string>();

export function setupRevisionDrain(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_revision_obligations (deployment_id TEXT NOT NULL, runtime_identity TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('notice','continuation','cleanup')), object_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','settled')),
    PRIMARY KEY (deployment_id, runtime_identity, kind, object_id));
    CREATE TABLE IF NOT EXISTS studio_revision_sidecars (identity TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, sidecars TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_notice_claims (notice_id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, runtime_identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_notice_config (deployment_id TEXT PRIMARY KEY, runtime_identity TEXT NOT NULL, signature TEXT NOT NULL);`);
}

/** One obligation an old runtime owes before its drain completes. A cleanup id names a durable credential handle, never its bytes. */
export interface DrainObligation { readonly deploymentId: string; readonly runtime: RuntimeIdentity; readonly kind: "notice" | "continuation" | "cleanup"; readonly objectId: string }
/**
 * Everything of one runtime the shared file still shows, from one read transaction; `complete` only when every list is empty.
 * `work`: accepted work not ended (its row, then its run once it has one, unless resumable). `runs`: owned queued or executing
 * runs, detached ones included (a run with work may be in both). `resumable`: owned (or its work's) paused/interrupted/waiting runs
 * with no settled continuation obligation naming them. `stranded`: the deployment's queued work whose owner has no live lease.
 */
export interface RevisionDrainState {
  readonly complete: boolean; readonly work: readonly string[]; readonly runs: readonly string[]; readonly resumable: readonly string[];
  readonly stranded: readonly string[]; readonly threads: readonly string[]; readonly tickets: readonly string[]; readonly stops: readonly string[];
  readonly obligations: readonly { readonly kind: string; readonly objectId: string }[];
}
export type RevisionOverlapRefusal = { readonly identity: string; readonly reason: "undeclared" | "unqualified"; readonly sidecars: readonly string[] };
export type RevisionOverlapEligibility = { readonly eligible: true } | { readonly eligible: false; readonly refusals: readonly RevisionOverlapRefusal[] };

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
export function identity(runtime: unknown, deploymentId: unknown, message: string): string {
  let key: string | null; try { key = runtimeKey(runtime as RuntimeIdentity); } catch { key = null; }
  if (key === null || typeof deploymentId !== "string" || own(runtime as object, "deploymentId") !== deploymentId) throw new Error(message);
  return key;
}
export function obligation(given: DrainObligation): readonly [string, string, string, string] {
  const deploymentId = own(given, "deploymentId"), kind = own(given, "kind"), objectId = own(given, "objectId");
  const key = identity(own(given, "runtime"), deploymentId, "Invalid drain obligation");
  if (typeof kind !== "string" || !KINDS.includes(kind) || typeof objectId !== "string" || objectId.length === 0 || objectId.length > 256) throw new Error("Invalid drain obligation");
  return [deploymentId as string, key, kind, objectId];
}
const liveLease = (db: Pick<SqliteConnection, "prepare">, key: string, phases: string) => db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN (${phases}) AND expires_at > ${NOW}`).get(key) !== undefined;

/** Records a pending obligation for a runtime holding a live lease. One already recorded keeps its state: settled never returns to pending. */
export function recordDrainObligation(db: SqliteConnection, given: DrainObligation): { readonly recorded: boolean; readonly state: "pending" | "settled" } {
  requireRevisionOverlap();
  const key = obligation(given);
  return sqliteTransaction(db, () => {
    if (!liveLease(db, key[1], "'active', 'draining'")) throw new Error("Revision ownership lost");
    const row = db.prepare("SELECT state FROM studio_revision_obligations WHERE deployment_id = ? AND runtime_identity = ? AND kind = ? AND object_id = ?").get(...key);
    if (row !== undefined) return { recorded: false, state: row.state === "settled" ? "settled" : "pending" } as const;
    db.prepare("INSERT INTO studio_revision_obligations VALUES (?, ?, ?, ?, 'pending')").run(...key);
    return { recorded: true, state: "pending" } as const;
  });
}

/** Settles a pending obligation exactly once, from any connection; false when it was settled already or never recorded. */
export function settleDrainObligation(db: SqliteConnection, given: DrainObligation): boolean {
  requireRevisionOverlap();
  const key = obligation(given);
  return sqliteTransaction(db, () => changes(db.prepare(`UPDATE studio_revision_obligations SET state = 'settled'
    WHERE deployment_id = ? AND runtime_identity = ? AND kind = ? AND object_id = ? AND state = 'pending'`).run(...key)) === 1);
}

/**
 * Claims one pending notice for the runtime that will deliver it, in one IMMEDIATE transaction that also proves the runtime
 * holds a live lease. Another runtime's live claim is never taken (false); a claim whose holder's lease is gone is taken over and the
 * holder's notice obligation settled with it. Records the claimer's pending obligation. `signature` names the delivery configuration
 * (destination and mode); a runtime whose signature differs from a live other runtime's is refused: `Notice configuration incompatible`.
 */
export function claimNotice(db: SqliteConnection, runtime: RuntimeIdentity, noticeId: string, signature: string): boolean {
  requireRevisionOverlap();
  const deploymentId = typeof runtime === "object" && runtime !== null ? own(runtime, "deploymentId") : undefined, key = identity(runtime, deploymentId, "Invalid notice claim");
  if (typeof noticeId !== "string" || noticeId.length === 0 || noticeId.length > 256 || typeof signature !== "string" || signature.length === 0 || signature.length > 512) throw new Error("Invalid notice claim");
  return sqliteTransaction(db, () => {
    if (!liveLease(db, key, "'active', 'draining'")) throw new Error("Revision ownership lost");
    const config = db.prepare("SELECT runtime_identity, signature FROM studio_notice_config WHERE deployment_id = ?").get(deploymentId as string);
    if (config !== undefined && config.signature !== signature && config.runtime_identity !== key && liveLease(db, String(config.runtime_identity), "'prepared', 'active', 'draining'")) {
      throw new Error("Notice configuration incompatible");
    }
    db.prepare("INSERT INTO studio_notice_config VALUES (?, ?, ?) ON CONFLICT(deployment_id) DO UPDATE SET runtime_identity = excluded.runtime_identity, signature = excluded.signature").run(deploymentId as string, key, signature);
    if (db.prepare("SELECT 1 FROM studio_run_notices WHERE notice_id = ? AND state = 'pending'").get(noticeId) === undefined) return false;
    const holder = db.prepare("SELECT runtime_identity FROM studio_notice_claims WHERE notice_id = ?").get(noticeId)?.runtime_identity;
    if (holder !== undefined && holder !== key) {
      if (liveLease(db, String(holder), "'prepared', 'active', 'draining'")) return false;
      db.prepare("UPDATE studio_revision_obligations SET state = 'settled' WHERE deployment_id = ? AND runtime_identity = ? AND kind = 'notice' AND object_id = ?").run(deploymentId as string, String(holder), noticeId);
    }
    db.prepare("INSERT INTO studio_notice_claims VALUES (?, ?, ?) ON CONFLICT(notice_id) DO UPDATE SET runtime_identity = excluded.runtime_identity").run(noticeId, deploymentId as string, key);
    db.prepare("INSERT OR IGNORE INTO studio_revision_obligations VALUES (?, ?, 'notice', ?, 'pending')").run(deploymentId as string, key, noticeId);
    return true;
  });
}

/** Settles every pending notice obligation of the runtime's deployment whose notice is no longer pending (sent, rejected, expired or purged); returns how many. */
export function settleNoticeObligations(db: SqliteConnection, runtime: RuntimeIdentity): number {
  requireRevisionOverlap();
  const deploymentId = typeof runtime === "object" && runtime !== null ? own(runtime, "deploymentId") : undefined;
  identity(runtime, deploymentId, "Invalid notice settlement");
  return sqliteTransaction(db, () => changes(db.prepare(`UPDATE studio_revision_obligations SET state = 'settled' WHERE deployment_id = ? AND kind = 'notice' AND state = 'pending'
    AND NOT EXISTS (SELECT 1 FROM studio_run_notices n WHERE n.notice_id = object_id AND n.state = 'pending')`).run(deploymentId as string)));
}

/** The drain predicate of one runtime, read in ONE transaction of the shared file (a snapshot; it takes no write lock). */
export function readRevisionDrain(db: SqliteConnection, deploymentId: string, runtime: RuntimeIdentity): RevisionDrainState {
  requireRevisionOverlap();
  const key = identity(runtime, deploymentId, "Invalid revision drain");
  const ids = (sql: string, ...params: string[]) => db.prepare(sql).all(...params).map((row) => String(own(row, "id")));
  const open = `w.deployment_id = ? AND w.runtime_identity = ? AND w.state NOT IN ('terminal', 'cancelled')`;
  db.exec("BEGIN;");
  try {
    // A work row stays 'queued' after its run starts (slices 5 and 10), so the run's own status decides once it exists (resumable: below).
    const work = ids(`SELECT w.run_id AS id FROM studio_revision_work w LEFT JOIN studio_runs r ON r.id = w.run_id WHERE ${open}
      AND (r.id IS NULL OR (r.status NOT IN ${ENDED} AND r.status NOT IN ${RESUMABLE} AND (r.owner_runtime IS NULL OR r.owner_runtime = w.runtime_identity))) ORDER BY w.run_id`, deploymentId, key);
    const runs = ids("SELECT id FROM studio_runs WHERE owner_runtime = ? AND status IN ('queued', 'running') ORDER BY id", key);
    const resumable = ids(`SELECT id FROM studio_runs r WHERE r.status IN ${RESUMABLE} AND (r.owner_runtime = ? OR (r.owner_runtime IS NULL
      AND EXISTS (SELECT 1 FROM studio_revision_work w WHERE w.run_id = r.id AND ${open}))) AND NOT EXISTS (SELECT 1 FROM studio_revision_obligations o
      WHERE o.deployment_id = ? AND o.runtime_identity = ? AND o.kind = 'continuation' AND o.object_id = r.id AND o.state = 'settled') ORDER BY id`, key, deploymentId, key, deploymentId, key);
    const stranded = ids(`SELECT w.run_id AS id FROM studio_revision_work w LEFT JOIN studio_runs r ON r.id = w.run_id WHERE w.deployment_id = ? AND w.runtime_identity <> ?
      AND w.state = 'queued' AND (r.id IS NULL OR (r.status = 'queued' AND r.owner_attempt IS NULL)) AND NOT EXISTS (SELECT 1 FROM studio_runtime_leases l
      WHERE l.identity = w.runtime_identity AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW}) ORDER BY w.run_id`, deploymentId, key);
    const threads = ids("SELECT thread_id AS id FROM studio_thread_admission WHERE deployment_id = ? AND runtime_identity = ? ORDER BY thread_id", deploymentId, key);
    const tickets = ids("SELECT request_id AS id FROM studio_admission_tickets WHERE deployment_id = ? AND runtime_identity = ? AND state = 'pending' ORDER BY request_id", deploymentId, key);
    const stops = ids(`SELECT DISTINCT s.run_id AS id FROM studio_stop_cancellations s WHERE s.deployment_id = ? AND s.state = 'pending'
      AND (EXISTS (SELECT 1 FROM studio_revision_work w WHERE w.run_id = s.run_id AND w.attempt_id = s.attempt_id AND w.runtime_identity = ?) OR EXISTS (SELECT 1 FROM studio_runs r
      WHERE r.id = s.run_id AND r.owner_runtime = ?)) ORDER BY s.run_id`, deploymentId, key, key);
    const obligations = db.prepare("SELECT kind, object_id FROM studio_revision_obligations WHERE deployment_id = ? AND runtime_identity = ? AND state = 'pending' ORDER BY rowid").all(deploymentId, key).map((row) => ({ kind: String(own(row, "kind")), objectId: String(own(row, "object_id")) }));
    const complete = [work, runs, resumable, stranded, threads, tickets, stops, obligations].every((list) => list.length === 0);
    return { complete, work, runs, resumable, stranded, threads, tickets, stops, obligations };
  } finally { db.exec("COMMIT;"); }
}

/** Declares, once per incarnation, the sidecars a runtime holding a live lease uses. A different later declaration is refused, never narrowed. */
export function declareRevisionSidecars(db: SqliteConnection, runtime: RuntimeIdentity, sidecars: readonly string[]): void {
  requireRevisionOverlap();
  const deploymentId = typeof runtime === "object" && runtime !== null ? own(runtime, "deploymentId") : undefined, key = identity(runtime, deploymentId, "Invalid revision sidecars");
  const names = Array.isArray(sidecars) ? Array.from({ length: sidecars.length }, (_, index) => Object.getOwnPropertyDescriptor(sidecars, String(index))?.value as unknown) : [0];
  if (names.some((name) => typeof name !== "string" || name.length === 0 || name.length > 64)) throw new Error("Invalid revision sidecars");
  const declared = JSON.stringify([...new Set(names as string[])].sort());
  sqliteTransaction(db, () => {
    if (!liveLease(db, key, "'prepared', 'active', 'draining'")) throw new Error("Revision ownership lost");
    const row = db.prepare("SELECT sidecars FROM studio_revision_sidecars WHERE identity = ?").get(key);
    if (row !== undefined && row.sidecars !== declared) throw new Error("Revision sidecars already declared");
    if (row === undefined) db.prepare("INSERT INTO studio_revision_sidecars VALUES (?, ?, ?)").run(key, deploymentId as string, declared);
  });
}

/**
 * Whether these runtimes (the one that would withdraw and its successor) may overlap: each must have declared its sidecars and
 * every one must be qualified. A read that writes nothing, so a cutover asks it before any withdrawal and falls back to stop-start.
 */
export function revisionOverlapEligibility(db: Pick<SqliteConnection, "prepare">, deploymentId: string, runtimes: readonly RuntimeIdentity[]): RevisionOverlapEligibility {
  requireRevisionOverlap();
  const refusals = runtimes.flatMap((runtime): RevisionOverlapRefusal[] => {
    const key = identity(runtime, deploymentId, "Invalid revision sidecars");
    const row = db.prepare("SELECT sidecars FROM studio_revision_sidecars WHERE identity = ? AND deployment_id = ?").get(key, deploymentId);
    if (row === undefined) return [{ identity: key, reason: "undeclared", sidecars: [] }];
    const unqualified = (JSON.parse(String(row.sidecars)) as string[]).filter((name) => !QUALIFIED_SIDECARS.has(name));
    return unqualified.length === 0 ? [] : [{ identity: key, reason: "unqualified", sidecars: unqualified }];
  });
  return refusals.length === 0 ? { eligible: true } : { eligible: false, refusals };
}
