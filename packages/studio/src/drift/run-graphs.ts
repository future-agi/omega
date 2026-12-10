// Which graph each run started on: one concern, one table in the dev store. A row is written at a new run's
// first event (after its run-index row exists) with the entry, the worker generation, and the fingerprints
// of what the entry declared then; it goes when the run goes (ON DELETE CASCADE from studio_runs).

import type { SqliteConnection } from "../store/sqlite.js";
import type { StudioGraphFingerprints } from "./fingerprints.js";

export interface StudioRunGraph {
  readonly runId: string;
  readonly entryId: string;
  readonly generation: number;
  readonly hostEpoch?: string;
  readonly fingerprints: StudioGraphFingerprints;
  readonly recordedAt: string;
}

export function setupRunGraphSchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_run_graphs (
      run_id TEXT PRIMARY KEY REFERENCES studio_runs (id) ON DELETE CASCADE,
      entry_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      nodes_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
  `);
  // Old runs keep NULL: a numeric generation alone cannot identify a worker across host lifetimes.
  if (!db.prepare("PRAGMA table_info(studio_run_graphs)").all().some((column) => column.name === "host_epoch")) {
    db.exec("ALTER TABLE studio_run_graphs ADD COLUMN host_epoch TEXT");
  }
}

export class StudioRunGraphStore {
  constructor(private readonly db: SqliteConnection) {}

  /** Records the graph a run started on; a run keeps the first one recorded. */
  record(graph: StudioRunGraph): void {
    this.db.prepare(`INSERT INTO studio_run_graphs (run_id, entry_id, generation, fingerprint, nodes_json, recorded_at, host_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING`)
      .run(graph.runId, graph.entryId, graph.generation, graph.fingerprints.entry, JSON.stringify(graph.fingerprints.nodes), graph.recordedAt,
        Object.hasOwn(graph, "hostEpoch") ? graph.hostEpoch ?? null : null);
  }

  get(runId: string): StudioRunGraph | undefined {
    const row = this.db.prepare("SELECT * FROM studio_run_graphs WHERE run_id = ?").get(runId);
    if (row === undefined) return undefined;
    return {
      runId: String(row.run_id), entryId: String(row.entry_id), generation: Number(row.generation), recordedAt: String(row.recorded_at),
      ...(typeof row.host_epoch === "string" ? { hostEpoch: row.host_epoch } : {}),
      fingerprints: { entry: String(row.fingerprint), nodes: JSON.parse(String(row.nodes_json)) as Record<string, string> }
    };
  }
}
