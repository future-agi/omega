// A run's recorded graph and lineage, and the writes that carry them, on the Postgres run store: drift/run-graphs.ts and
// lineage/lineage-store.ts statement for statement, so a run's graph and lineage written through one replica are read through
// every other. A fork's link, lineage and graph commit in ONE transaction (a managed revision's: its revision gate); a
// thread copy's thread, runs, events, graphs, links, lineage and core's records commit in one too. Neither table refers to
// studio_runs: a run's rows are written beside its index row, never ahead of the link that names it.

import { copiedStartMetadataJson } from "../content-lane/copy-provenance.js";
import { workflowRunRecord, type JsonObject } from "@omega/core";
import type { StudioRunLineage } from "@omega/studio-protocol";
import type { StudioRunGraph } from "../drift/run-graphs.js";
import { lineageFromRow } from "../lineage/lineage-store.js";
import type { StudioRunLink } from "../threads/thread-store.js";
import { query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { writeRunPolicy } from "./postgres-run-policies.js";
import type { StudioForkRecord, StudioForkRecords, StudioRunGraphRecords, StudioRunLineageRecords, StudioThreadCopy } from "./run-store-lineage.js";

/** A run's graph, recorded once: the first row stays. */
export async function insertRunGraph(sql: Transact, graph: StudioRunGraph): Promise<void> {
  await sql(`INSERT INTO studio_run_graphs (run_id, entry_id, generation, fingerprint, nodes_json, recorded_at, host_epoch)
    VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (run_id) DO NOTHING`,
  [graph.runId, graph.entryId, graph.generation, graph.fingerprints.entry, JSON.stringify(graph.fingerprints.nodes), graph.recordedAt,
    Object.hasOwn(graph, "hostEpoch") ? graph.hostEpoch ?? null : null]);
}

/** A run's lineage, recorded once: the first row stays. */
export async function insertRunLineage(sql: Transact, runId: string, lineage: StudioRunLineage): Promise<void> {
  await sql(`INSERT INTO studio_run_lineage (run_id, relation, parent_run_id, parent_checkpoint_id, parent_step, root_run_id, edited_json, inherited_json, reason, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (run_id) DO NOTHING`,
  [runId, lineage.relation, lineage.parentRunId, lineage.parentCheckpointId, lineage.parentStep, lineage.rootRunId, JSON.stringify(lineage.editedNodeIds),
    JSON.stringify(lineage.inheritedNodeIds), lineage.reason, lineage.createdAt]);
}

export class PostgresStudioRunGraphStore implements StudioRunGraphRecords {
  constructor(private readonly pool: PostgresPool) {}

  async record(graph: StudioRunGraph): Promise<void> {
    await transaction(this.pool, "record a run graph", (sql) => insertRunGraph(sql, graph));
  }

  async get(runId: string): Promise<StudioRunGraph | undefined> {
    const row = (await query(this.pool, "read a run graph", "SELECT * FROM studio_run_graphs WHERE run_id = $1", [runId])).rows[0];
    return row === undefined ? undefined : graphFromRow(row);
  }
}

function graphFromRow(row: Record<string, unknown>): StudioRunGraph {
  return {
    runId: String(row.run_id), entryId: String(row.entry_id), generation: Number(row.generation), recordedAt: String(row.recorded_at),
    ...(typeof row.host_epoch === "string" ? { hostEpoch: row.host_epoch } : {}),
    fingerprints: { entry: String(row.fingerprint), nodes: JSON.parse(String(row.nodes_json)) as Record<string, string> }
  };
}

export class PostgresStudioRunLineageStore implements StudioRunLineageRecords {
  constructor(private readonly pool: PostgresPool) {}

  async record(runId: string, lineage: StudioRunLineage): Promise<void> {
    await transaction(this.pool, "record a run's lineage", (sql) => insertRunLineage(sql, runId, lineage));
  }

  async get(runId: string): Promise<StudioRunLineage | undefined> {
    const row = (await query(this.pool, "read a run's lineage", "SELECT * FROM studio_run_lineage WHERE run_id = $1", [runId])).rows[0];
    return row === undefined ? undefined : lineageFromRow(row);
  }

  async all(): Promise<ReadonlyMap<string, StudioRunLineage>> {
    return new Map((await query(this.pool, "read every run's lineage", "SELECT * FROM studio_run_lineage")).rows.map((row) => [String(row.run_id), lineageFromRow(row)]));
  }

  async rootOf(runId: string): Promise<string> {
    return (await this.get(runId))?.rootRunId ?? runId;
  }
}

/** The fork and thread copy writes of the Postgres run store. */
export class PostgresStudioForkStore implements StudioForkRecords {
  private readonly gates: PostgresRevisionOwnership;

  constructor(private readonly pool: PostgresPool) {
    this.gates = new PostgresRevisionOwnership(pool);
  }

  async recordFork(record: StudioForkRecord): Promise<void> {
    const write = async (sql: Transact): Promise<void> => {
      if (record.inheritWebhookFrom !== undefined) {
        await sql(`INSERT INTO studio_run_webhooks (run_id, webhook, context_json, created_at)
          SELECT $1, webhook, context_json, $2 FROM studio_run_webhooks WHERE run_id = $3`,
        [record.link.runId, record.link.createdAt, record.inheritWebhookFrom]);
      }
      await insertRunLink(sql, record.link);
      if (record.policy !== undefined) await writeRunPolicy(sql, record.policy);
      await insertRunLineage(sql, record.link.runId, record.lineage);
      if (record.graph !== undefined) await insertRunGraph(sql, record.graph);
      if (record.idempotencyKey !== undefined) {
        await sql("UPDATE studio_idempotency SET resource = 'run', resource_id = $1 WHERE key = $2", [record.link.runId, record.idempotencyKey]);
      }
    };
    // A managed revision's writes are made in its gate: one transaction under the deployment's revision lock, refused unless the
    // runtime is the current admission with a live lease. Any other fork is one transaction of its own.
    if (record.runtime !== undefined) await this.gates.withCurrentAdmission(record.runtime, write);
    else await transaction(this.pool, "record a fork", write);
  }

  copyThread(copy: StudioThreadCopy): Promise<void> {
    return transaction(this.pool, "copy a thread", async (sql) => {
      const { thread } = copy;
      await sql(`INSERT INTO studio_threads (id, entry_id, name, metadata_json, model, created_at, updated_at, ttl_json)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [thread.id, thread.entryId, thread.name, JSON.stringify(thread.metadata), thread.model ?? null, thread.createdAt, thread.updatedAt,
        Object.hasOwn(thread, "ttl") ? JSON.stringify(thread.ttl) ?? null : null]);
      const lineages = new Map((await sql("SELECT * FROM studio_run_lineage")).rows.map((row) => [String(row.run_id), lineageFromRow(row)]));
      const indexed = new Set<string>();
      for (const run of copy.runs) {
        if (run.core !== undefined) await insertCoreRecord(sql, run.core);
        if (await copyRun(sql, copy, run.from, run.to, run.toolReviewForms)) indexed.add(run.from);
      }
      for (const run of copy.runs) {
        const link = (await sql("SELECT entry_id, created_at FROM studio_run_links WHERE run_id = $1", [run.from])).rows[0];
        await insertRunLink(sql, {
          runId: run.to, threadId: thread.id, entryId: link === undefined ? copy.entryId : (link.entry_id === null ? null : String(link.entry_id)),
          createdAt: link === undefined ? copy.at : String(link.created_at)
        });
        // A lineage row follows the run's index row; a run Studio never indexed keeps none.
        if (indexed.has(run.from)) await insertRunLineage(sql, run.to, copy.lineageOf(run.from, lineages.get(run.from)));
      }
    });
  }
}

async function insertRunLink(sql: Transact, link: StudioRunLink): Promise<void> {
  await sql("INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES ($1, $2, $3, $4)", [link.runId, link.threadId, link.entryId, link.createdAt]);
}

/** Core's record of a copied run, in the same table and statement core's own store writes it with. */
async function insertCoreRecord(sql: Transact, create: NonNullable<StudioThreadCopy["runs"][number]["core"]>): Promise<void> {
  const record = workflowRunRecord(create);
  await sql(`INSERT INTO omega_workflow_runs (id, status, created_at, record) VALUES ($1, $2, $3, $4::jsonb)
    ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, created_at = EXCLUDED.created_at, record = EXCLUDED.record`,
  [record.id, record.status, record.createdAt, JSON.stringify(record)]);
}

/** One run's rows under its new id, every original run or thread id inside them replaced, no claim and no owner. True when the run has an index row. */
async function copyRun(sql: Transact, copy: StudioThreadCopy, runId: string, id: string, toolReviewForms?: readonly string[]): Promise<boolean> {
  const stored = (await sql(`SELECT workflow_id, status, attempt, execution_id, trace_id, created_at, started_at, updated_at, interrupted_at, last_checkpoint_id,
    workflow_json, breakpoints_json, input_json, steps_json, checkpoints_json, published_metadata_json, start_metadata_json, mask_scope FROM studio_runs WHERE id = $1`, [runId])).rows[0];
  const row = stored === undefined ? undefined : Object.assign(Object.create(null) as Record<string, unknown>, stored);
  if (row !== undefined) {
    // History copies preserve the published projection, unlike execution forks/replays; input is not a fallback. Ids inside it are renamed too.
    const renamedMetadata = typeof row.published_metadata_json === "string" ? copy.rewriteMetadata(JSON.parse(row.published_metadata_json) as JsonObject) : undefined;
    const published = renamedMetadata === undefined ? null : JSON.stringify(renamedMetadata);
    // A fork's last run ends at the chosen checkpoint; when that drops later ones it is a run paused there, so Continue resumes from it.
    let status: unknown = Object.hasOwn(row, "status") ? row.status : null, interruptedAt: unknown = row.interrupted_at, lastCheckpointId: unknown = row.last_checkpoint_id;
    let checkpointsJson = String(row.checkpoints_json);
    if (copy.fork?.runId === runId) {
      const checkpoints = JSON.parse(checkpointsJson) as unknown;
      const at = !Array.isArray(checkpoints) ? -1 : checkpoints.findIndex((item: unknown) => typeof item === "object" && item !== null && (item as { id?: unknown }).id === copy.fork!.checkpointId);
      if (at >= 0 && Array.isArray(checkpoints) && at < checkpoints.length - 1) {
        checkpointsJson = JSON.stringify(checkpoints.slice(0, at + 1));
        status = "interrupted"; interruptedAt = copy.at; lastCheckpointId = copy.fork.checkpointId;
      }
    }
    const start = typeof row.start_metadata_json === "string" ? row.start_metadata_json : undefined;
    const startMetadata = copiedStartMetadataJson(start, String(row.input_json), copy.rewrite, toolReviewForms);
    await sql(`INSERT INTO studio_runs (id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt, execution_id, trace_id, created_at,
      started_at, updated_at, interrupted_at, last_checkpoint_id, core_claim_id, workflow_json, input_json, breakpoints_json, steps_json, checkpoints_json,
      published_metadata_json, start_metadata_json, mask_scope)
      VALUES ($1, $2, $3, NULL, NULL, NULL, $4, $5, $6, $7, $8, $9, $10, $11, NULL, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [id, row.workflow_id, status, row.attempt, row.execution_id, row.trace_id, row.created_at, row.started_at, row.updated_at, interruptedAt,
      lastCheckpointId, row.workflow_json, copy.rewrite(String(row.input_json)), row.breakpoints_json, copy.rewrite(String(row.steps_json)),
      copy.rewrite(checkpointsJson), published,
      // The start metadata is the record thread history reads: a copy keeps it, so a resume's keys stay off earlier checkpoints.
      startMetadata,
      // A copy carries what its source's servers knew: the same mask scope (runs/run-masks.ts checkRun).
      typeof row.mask_scope === "string" ? row.mask_scope : null]);
    await sql(`INSERT INTO studio_run_graphs (run_id, entry_id, generation, fingerprint, nodes_json, recorded_at)
      SELECT $1, entry_id, generation, fingerprint, nodes_json, recorded_at FROM studio_run_graphs WHERE run_id = $2`, [id, runId]);
    // Keep only the seed's provenance, not the original run's scheduling or delivery policy.
    await sql(`INSERT INTO studio_run_policies (run_id, policy_json, created_at)
      SELECT $1, json_build_object('runId', $1::text, 'createdAt', created_at, 'threadStateSeeded', true)::text, created_at
      FROM studio_run_policies WHERE run_id = $2 AND policy_json::jsonb -> 'threadStateSeeded' = 'true'::jsonb`, [id, runId]);
  }
  for (const event of (await sql("SELECT seq, kind, event_json FROM studio_run_events WHERE run_id = $1 ORDER BY seq", [runId])).rows) {
    await sql("INSERT INTO studio_run_events (run_id, seq, kind, event_json) VALUES ($1, $2, $3, $4)", [id, event.seq, event.kind, copy.rewrite(String(event.event_json))]);
  }
  return row !== undefined;
}

