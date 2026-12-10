// Durable drain obligations and sidecar eligibility on the Postgres run store (store/revision-drain.ts, gate for gate).
// An old runtime's drain is complete only when the store's database, read in one gate, shows nothing of it left: its
// runs and run notices are in this database's studio_runs and studio_run_notices, so the drain reads them here, beside
// the ledger, never in a SQLite file that cannot see them. Every gate holds the deployment's revision lock
// (postgres-revision-lock.ts). Nothing here is reached unless revision overlap is on (the default;
// OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off).

import {
  identity, obligation, QUALIFIED_SIDECARS, type DrainObligation, type RevisionDrainState, type RevisionOverlapEligibility, type RevisionOverlapRefusal
} from "../store/revision-drain.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { requireRevisionOverlap } from "../store/revision-work.js";
import { NOW_MS, query, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";

const C = 'COLLATE "C"';
const ENDED = "('succeeded', 'failed', 'refused', 'cancelled')", RESUMABLE = "('paused', 'interrupted', 'waiting')";
const LEDGER_TABLES = ["studio_revision_obligations", "studio_revision_sidecars", "studio_notice_claims", "studio_notice_config"] as const;

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
const deploymentOf = (runtime: unknown): unknown => (typeof runtime === "object" && runtime !== null ? own(runtime, "deploymentId") : undefined);
/** A live lease in one of `phases`, held FOR SHARE so a revoke or renewal of it waits for this gate to commit. */
async function liveLease(sql: Transact, key: string, phases: string): Promise<boolean> {
  return (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN (${phases}) AND expires_at > ${NOW_MS} FOR SHARE`, [key])).rows.length > 0;
}

/** The tables are migration 6 of the store's schema (postgres-revision-schema.ts); this checks they are there. */
export async function setupRevisionDrain(pool: PostgresPool): Promise<void> {
  const row = (await query(pool, "check the revision drain tables", `SELECT ${LEDGER_TABLES.map((table, index) => `to_regclass('${table}') IS NOT NULL AS t${String(index)}`).join(", ")}`)).rows[0];
  if (row === undefined || LEDGER_TABLES.some((_, index) => row[`t${String(index)}`] !== true)) throw new Error("The Postgres run store schema has no revision drain tables");
}

/** Records a pending obligation for a runtime holding a live lease. One already recorded keeps its state: settled never returns to pending. */
export async function recordDrainObligation(pool: PostgresPool, given: DrainObligation): Promise<{ readonly recorded: boolean; readonly state: "pending" | "settled" }> {
  requireRevisionOverlap();
  const key = obligation(given);
  return revisionGate(pool, "record a drain obligation", key[0], async (sql) => {
    if (!await liveLease(sql, key[1], "'active', 'draining'")) throw new Error("Revision ownership lost");
    const row = (await sql("SELECT state FROM studio_revision_obligations WHERE deployment_id = $1 AND runtime_identity = $2 AND kind = $3 AND object_id = $4", key)).rows[0];
    if (row !== undefined) return { recorded: false, state: row.state === "settled" ? "settled" : "pending" } as const;
    await sql("INSERT INTO studio_revision_obligations VALUES ($1, $2, $3, $4, 'pending')", key);
    return { recorded: true, state: "pending" } as const;
  });
}

/** Settles a pending obligation exactly once, from any connection; false when it was settled already or never recorded. */
export async function settleDrainObligation(pool: PostgresPool, given: DrainObligation): Promise<boolean> {
  requireRevisionOverlap();
  const key = obligation(given);
  return revisionGate(pool, "settle a drain obligation", key[0], async (sql) => (await sql(`UPDATE studio_revision_obligations SET state = 'settled'
    WHERE deployment_id = $1 AND runtime_identity = $2 AND kind = $3 AND object_id = $4 AND state = 'pending'`, key)).rowCount === 1);
}

/**
 * Claims one pending notice for the runtime that will deliver it, in one gate that also proves the runtime holds a live
 * lease. Another runtime's live claim is never taken (false); a claim whose holder's lease is gone is taken over and the
 * holder's notice obligation settled with it. Records the claimer's pending obligation. `signature` names the delivery
 * configuration (destination and mode); a runtime whose signature differs from a live other runtime's is refused:
 * `Notice configuration incompatible`. The notice is read from this store's studio_run_notices.
 */
export async function claimNotice(pool: PostgresPool, runtime: RuntimeIdentity, noticeId: string, signature: string): Promise<boolean> {
  requireRevisionOverlap();
  const deploymentId = deploymentOf(runtime), key = identity(runtime, deploymentId, "Invalid notice claim");
  if (typeof noticeId !== "string" || noticeId.length === 0 || noticeId.length > 256 || typeof signature !== "string" || signature.length === 0 || signature.length > 512) throw new Error("Invalid notice claim");
  const dep = deploymentId as string;
  return revisionGate(pool, "claim a run notice", dep, async (sql) => {
    if (!await liveLease(sql, key, "'active', 'draining'")) throw new Error("Revision ownership lost");
    const config = (await sql("SELECT runtime_identity, signature FROM studio_notice_config WHERE deployment_id = $1", [dep])).rows[0];
    if (config !== undefined && config.signature !== signature && config.runtime_identity !== key && await liveLease(sql, String(config.runtime_identity), "'prepared', 'active', 'draining'")) {
      throw new Error("Notice configuration incompatible");
    }
    await sql(`INSERT INTO studio_notice_config VALUES ($1, $2, $3) ON CONFLICT (deployment_id) DO UPDATE SET runtime_identity = excluded.runtime_identity,
      signature = excluded.signature`, [dep, key, signature]);
    if ((await sql("SELECT 1 FROM studio_run_notices WHERE notice_id = $1 AND state = 'pending'", [noticeId])).rows.length === 0) return false;
    const holder = (await sql("SELECT runtime_identity FROM studio_notice_claims WHERE notice_id = $1", [noticeId])).rows[0]?.runtime_identity;
    if (holder !== undefined && holder !== key) {
      if (await liveLease(sql, String(holder), "'prepared', 'active', 'draining'")) return false;
      await sql(`UPDATE studio_revision_obligations SET state = 'settled' WHERE deployment_id = $1 AND runtime_identity = $2 AND kind = 'notice'
        AND object_id = $3`, [dep, String(holder), noticeId]);
    }
    await sql("INSERT INTO studio_notice_claims VALUES ($1, $2, $3) ON CONFLICT (notice_id) DO UPDATE SET runtime_identity = excluded.runtime_identity", [noticeId, dep, key]);
    await sql("INSERT INTO studio_revision_obligations VALUES ($1, $2, 'notice', $3, 'pending') ON CONFLICT DO NOTHING", [dep, key, noticeId]);
    return true;
  });
}

/** Settles every pending notice obligation of the runtime's deployment whose notice is no longer pending (sent, rejected, expired or purged); returns how many. */
export async function settleNoticeObligations(pool: PostgresPool, runtime: RuntimeIdentity): Promise<number> {
  requireRevisionOverlap();
  const deploymentId = deploymentOf(runtime);
  identity(runtime, deploymentId, "Invalid notice settlement");
  return revisionGate(pool, "settle notice obligations", deploymentId as string, async (sql) => Number((await sql(`UPDATE studio_revision_obligations o SET state = 'settled'
    WHERE o.deployment_id = $1 AND o.kind = 'notice' AND o.state = 'pending'
    AND NOT EXISTS (SELECT 1 FROM studio_run_notices n WHERE n.notice_id = o.object_id AND n.state = 'pending')`, [deploymentId])).rowCount ?? 0));
}

/**
 * The drain predicate of one runtime, read in its deployment's gate as ONE statement: one snapshot of the ledger and of
 * this store's runs, so no list is read against a different moment than another. Lists are ordered by id (bytewise);
 * pending obligations in the order they were recorded.
 */
export async function readRevisionDrain(pool: PostgresPool, deploymentId: string, runtime: RuntimeIdentity): Promise<RevisionDrainState> {
  requireRevisionOverlap();
  const key = identity(runtime, deploymentId, "Invalid revision drain");
  const open = "w.deployment_id = $1 AND w.runtime_identity = $2 AND w.state NOT IN ('terminal', 'cancelled')";
  const ids = (select: string) => `(SELECT COALESCE(json_agg(q.id ORDER BY q.id ${C}), '[]'::json) FROM (${select}) q (id))`;
  return revisionGate(pool, "read a revision drain", deploymentId, async (sql) => {
    // A work row stays 'queued' after its run starts, so the run's own status decides once it exists (resumable: below).
    const row = (await sql(`SELECT
      ${ids(`SELECT w.run_id FROM studio_revision_work w LEFT JOIN studio_runs r ON r.id = w.run_id WHERE ${open}
        AND (r.id IS NULL OR (r.status NOT IN ${ENDED} AND r.status NOT IN ${RESUMABLE} AND (r.owner_runtime IS NULL OR r.owner_runtime = w.runtime_identity)))`)} AS work,
      ${ids("SELECT id FROM studio_runs WHERE owner_runtime = $2 AND status IN ('queued', 'running')")} AS runs,
      ${ids(`SELECT r.id FROM studio_runs r WHERE r.status IN ${RESUMABLE} AND (r.owner_runtime = $2 OR (r.owner_runtime IS NULL
        AND EXISTS (SELECT 1 FROM studio_revision_work w WHERE w.run_id = r.id AND ${open}))) AND NOT EXISTS (SELECT 1 FROM studio_revision_obligations o
        WHERE o.deployment_id = $1 AND o.runtime_identity = $2 AND o.kind = 'continuation' AND o.object_id = r.id AND o.state = 'settled')`)} AS resumable,
      ${ids(`SELECT w.run_id FROM studio_revision_work w LEFT JOIN studio_runs r ON r.id = w.run_id WHERE w.deployment_id = $1 AND w.runtime_identity <> $2
        AND w.state = 'queued' AND (r.id IS NULL OR (r.status = 'queued' AND r.owner_attempt IS NULL)) AND NOT EXISTS (SELECT 1 FROM studio_runtime_leases l
        WHERE l.identity = w.runtime_identity AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW_MS})`)} AS stranded,
      ${ids("SELECT thread_id FROM studio_thread_admission WHERE deployment_id = $1 AND runtime_identity = $2")} AS threads,
      ${ids("SELECT request_id FROM studio_admission_tickets WHERE deployment_id = $1 AND runtime_identity = $2 AND state = 'pending'")} AS tickets,
      ${ids(`SELECT DISTINCT s.run_id FROM studio_stop_cancellations s WHERE s.deployment_id = $1 AND s.state = 'pending'
        AND (EXISTS (SELECT 1 FROM studio_revision_work w WHERE w.run_id = s.run_id AND w.attempt_id = s.attempt_id AND w.runtime_identity = $2) OR EXISTS (SELECT 1 FROM studio_runs r
        WHERE r.id = s.run_id AND r.owner_runtime = $2))`)} AS stops,
      (SELECT COALESCE(json_agg(json_build_object('kind', o.kind, 'objectId', o.object_id) ORDER BY (o.xmin::text)::bigint, o.ctid), '[]'::json)
        FROM studio_revision_obligations o WHERE o.deployment_id = $1 AND o.runtime_identity = $2 AND o.state = 'pending') AS obligations`, [deploymentId, key])).rows[0] ?? {};
    const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((id) => String(id)) : []);
    const work = list(row.work), runs = list(row.runs), resumable = list(row.resumable), stranded = list(row.stranded);
    const threads = list(row.threads), tickets = list(row.tickets), stops = list(row.stops);
    const obligations = (Array.isArray(row.obligations) ? row.obligations as unknown[] : []).map((entry) => ({
      kind: String(own(entry as object, "kind")), objectId: String(own(entry as object, "objectId"))
    }));
    const complete = [work, runs, resumable, stranded, threads, tickets, stops, obligations].every((entries) => entries.length === 0);
    return { complete, work, runs, resumable, stranded, threads, tickets, stops, obligations };
  });
}

/** Declares, once per incarnation, the sidecars a runtime holding a live lease uses. A different later declaration is refused, never narrowed. */
export async function declareRevisionSidecars(pool: PostgresPool, runtime: RuntimeIdentity, sidecars: readonly string[]): Promise<void> {
  requireRevisionOverlap();
  const deploymentId = deploymentOf(runtime), key = identity(runtime, deploymentId, "Invalid revision sidecars");
  const names = Array.isArray(sidecars) ? Array.from({ length: sidecars.length }, (_, index) => Object.getOwnPropertyDescriptor(sidecars, String(index))?.value as unknown) : [0];
  if (names.some((name) => typeof name !== "string" || name.length === 0 || name.length > 64)) throw new Error("Invalid revision sidecars");
  const declared = JSON.stringify([...new Set(names as string[])].sort());
  await revisionGate(pool, "declare revision sidecars", deploymentId as string, async (sql) => {
    if (!await liveLease(sql, key, "'prepared', 'active', 'draining'")) throw new Error("Revision ownership lost");
    const row = (await sql("SELECT sidecars FROM studio_revision_sidecars WHERE identity = $1", [key])).rows[0];
    if (row !== undefined && row.sidecars !== declared) throw new Error("Revision sidecars already declared");
    if (row === undefined) await sql("INSERT INTO studio_revision_sidecars VALUES ($1, $2, $3)", [key, deploymentId, declared]);
  });
}

/**
 * Whether these runtimes (the one that would withdraw and its successor) may overlap: each must have declared its sidecars and
 * every one must be qualified. A read that writes nothing, in the deployment's gate, so a cutover asks it before any withdrawal
 * and falls back to stop-start.
 */
export async function revisionOverlapEligibility(pool: PostgresPool, deploymentId: string, runtimes: readonly RuntimeIdentity[]): Promise<RevisionOverlapEligibility> {
  requireRevisionOverlap();
  const keys = runtimes.map((runtime) => identity(runtime, deploymentId, "Invalid revision sidecars"));
  return revisionGate(pool, "read revision overlap eligibility", deploymentId, async (sql) => {
    const refusals: RevisionOverlapRefusal[] = [];
    for (const key of keys) {
      const row = (await sql("SELECT sidecars FROM studio_revision_sidecars WHERE identity = $1 AND deployment_id = $2", [key, deploymentId])).rows[0];
      if (row === undefined) {
        refusals.push({ identity: key, reason: "undeclared", sidecars: [] });
        continue;
      }
      const unqualified = (JSON.parse(String(row.sidecars)) as string[]).filter((name) => !QUALIFIED_SIDECARS.has(name));
      if (unqualified.length > 0) refusals.push({ identity: key, reason: "unqualified", sidecars: unqualified });
    }
    return refusals.length === 0 ? { eligible: true } as const : { eligible: false, refusals } as const;
  });
}
