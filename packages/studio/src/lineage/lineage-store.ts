// Where each run came from: one concern, one table in the dev store. A run forked, replayed or copied from another
// has one row (written at its first event, after its run-index row exists): the relation, the parent run and the
// checkpoint it started from, the chain's root, the nodes edited and inherited, and the reason. Core's records never
// hold it. A row goes when its run goes (ON DELETE CASCADE from studio_runs); a parent deleted later leaves the child's
// row naming it, and the child is then shown at the top of its thread's tree.

import type { StudioRunLineage, StudioRunRelation } from "@omega/studio-protocol";
import type { StudioDevStore } from "../store/dev-store.js";
import type { SqliteConnection } from "../store/sqlite.js";

const stores = new WeakMap<SqliteConnection, StudioLineageStore>();

/** The dev store's lineage table (made on first use). */
export function studioLineage(devStore: StudioDevStore): StudioLineageStore {
  const db = devStore.sqlite;
  let store = stores.get(db);
  if (store === undefined) {
    store = new StudioLineageStore(db);
    stores.set(db, store);
  }
  return store;
}

export class StudioLineageStore {
  constructor(private readonly db: SqliteConnection) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_run_lineage (
        run_id TEXT PRIMARY KEY REFERENCES studio_runs (id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        parent_run_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        parent_step INTEGER,
        root_run_id TEXT NOT NULL,
        edited_json TEXT NOT NULL,
        inherited_json TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS studio_run_lineage_by_parent ON studio_run_lineage (parent_run_id);
    `);
  }

  /** Records where a run came from; a run keeps the first row recorded. */
  record(runId: string, lineage: StudioRunLineage): void {
    this.db.prepare(`INSERT INTO studio_run_lineage (run_id, relation, parent_run_id, parent_checkpoint_id, parent_step, root_run_id, edited_json,
      inherited_json, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING`).run(
      runId, lineage.relation, lineage.parentRunId, lineage.parentCheckpointId, lineage.parentStep, lineage.rootRunId, JSON.stringify(lineage.editedNodeIds),
      JSON.stringify(lineage.inheritedNodeIds), lineage.reason, lineage.createdAt
    );
  }

  get(runId: string): StudioRunLineage | undefined {
    const row = this.db.prepare("SELECT * FROM studio_run_lineage WHERE run_id = ?").get(runId);
    return row === undefined ? undefined : lineageFromRow(row);
  }

  /** Every run's lineage, by run id: what thread views read their run trees from. */
  all(): ReadonlyMap<string, StudioRunLineage> {
    return new Map(this.db.prepare("SELECT * FROM studio_run_lineage").all().map((row) => [String(row.run_id), lineageFromRow(row)]));
  }

  /** The root of a chain that continues from `runId`: its own root, or itself when it came from no run. */
  rootOf(runId: string): string {
    return this.get(runId)?.rootRunId ?? runId;
  }
}

export function lineageFromRow(row: Record<string, unknown>): StudioRunLineage {
  return {
    relation: String(row.relation) as StudioRunRelation,
    parentRunId: String(row.parent_run_id),
    parentCheckpointId: row.parent_checkpoint_id === null ? null : String(row.parent_checkpoint_id),
    parentStep: row.parent_step === null ? null : Number(row.parent_step),
    rootRunId: String(row.root_run_id),
    editedNodeIds: JSON.parse(String(row.edited_json)) as string[],
    inheritedNodeIds: JSON.parse(String(row.inherited_json)) as string[],
    reason: row.reason === null ? null : String(row.reason),
    createdAt: String(row.created_at)
  };
}
