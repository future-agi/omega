// A migration of the Postgres run store: each run's recorded graph and lineage, mirroring the SQLite tables column for column
// (drift/run-graphs.ts, lineage/lineage-store.ts). Ids and times are `text COLLATE "C"`, so comparing and ordering them is
// byte-wise as in SQLite. Neither table refers to studio_runs (as studio_run_links and studio_run_events do not): a fork
// writes a run's link, lineage and graph in one transaction beside its index row.

export const FORK_COPY_MIGRATION = `
  CREATE TABLE studio_run_graphs (
    run_id text COLLATE "C" PRIMARY KEY,
    entry_id text NOT NULL,
    generation integer NOT NULL,
    fingerprint text NOT NULL,
    nodes_json text NOT NULL,
    recorded_at text COLLATE "C" NOT NULL,
    host_epoch text
  );
  CREATE TABLE studio_run_lineage (
    run_id text COLLATE "C" PRIMARY KEY,
    relation text NOT NULL,
    parent_run_id text COLLATE "C" NOT NULL,
    parent_checkpoint_id text,
    parent_step integer,
    root_run_id text COLLATE "C" NOT NULL,
    edited_json text NOT NULL,
    inherited_json text NOT NULL,
    reason text,
    created_at text COLLATE "C" NOT NULL
  );
  CREATE INDEX studio_run_lineage_by_parent ON studio_run_lineage (parent_run_id);
`;
