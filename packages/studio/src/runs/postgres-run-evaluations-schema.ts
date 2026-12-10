// Migration 14 of the Postgres run store: the evaluations of runs (run-evaluations.ts), stored with the runs they score so every
// server on the database lists and reads them. An evaluation names a row of `studio_runs` in this same database and goes when
// that row goes (a run deleted, aged out by retention), as the SQLite table's key does. `seq` is the order they were stored in.

export const RUN_EVALUATIONS_MIGRATION = `
  CREATE TABLE studio_run_evaluations (
    seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    id text COLLATE "C" PRIMARY KEY,
    run_id text COLLATE "C" NOT NULL REFERENCES studio_runs (id) ON DELETE CASCADE,
    evaluation_json text NOT NULL,
    created_at text COLLATE "C" NOT NULL
  );
  CREATE INDEX studio_run_evaluations_by_run ON studio_run_evaluations (run_id, created_at);
`;
