// A migration of the Postgres run store: crons, their firing ledger and the heartbeat of each process that fires them,
// mirroring the SQLite tables column for column (runs/crons.ts, store/dev-store.ts). A cron on a thread refers to the thread
// row and goes with it, as the SQLite table's foreign key does. Ids and times are `text COLLATE "C"`, so comparing and ordering
// them is byte-wise as in SQLite, whatever the database's locale; `paused` is a boolean where SQLite keeps 0 and 1.
//
// A firing is one row per cron and scheduled time, so one time never fires twice: its claim is the write that inserts it. The
// two triggers keep a run's terminal evidence on the firing that started it, in the write that settles or removes the run, so a
// completion cleanup still finds it after retention or a delete took the run itself.

export const CRONS_MIGRATION = `
  CREATE TABLE studio_crons (
    id text COLLATE "C" PRIMARY KEY,
    thread_id text COLLATE "C" REFERENCES studio_threads (id) ON DELETE CASCADE,
    entry_id text NOT NULL,
    schedule text NOT NULL,
    timezone text NOT NULL,
    request_json text NOT NULL,
    paused boolean NOT NULL DEFAULT false,
    next_run_at text COLLATE "C",
    last_run_at text COLLATE "C",
    last_run_id text,
    last_skipped_at text COLLATE "C",
    created_at text COLLATE "C" NOT NULL,
    created_by text NOT NULL,
    updated_at text COLLATE "C" NOT NULL,
    dispatch_tenant text,
    dispatch_request text,
    owner_json text,
    thread_stamp_json text,
    creator_scope text,
    enabled_at text COLLATE "C"
  );
  CREATE INDEX studio_crons_due ON studio_crons (paused, next_run_at);
  CREATE INDEX studio_crons_by_thread ON studio_crons (thread_id);
  CREATE TABLE studio_cron_firings (
    cron_id text COLLATE "C" NOT NULL,
    scheduled_at text COLLATE "C" NOT NULL,
    idempotency_key text NOT NULL,
    run_id text,
    state text NOT NULL,
    reason text,
    created_at text COLLATE "C" NOT NULL,
    claimant text,
    on_run_completed text,
    cleanup_thread_id text,
    cleaned_at text COLLATE "C",
    cleanup_ready_at text COLLATE "C",
    owner_runtime text,
    admitted_generation integer,
    reserved_run_id text,
    PRIMARY KEY (cron_id, scheduled_at),
    CONSTRAINT studio_cron_firings_revision CHECK (
      (owner_runtime IS NULL)::integer + (admitted_generation IS NULL)::integer + (reserved_run_id IS NULL)::integer IN (0, 3))
  );
  CREATE INDEX studio_cron_firings_by_state ON studio_cron_firings (state, created_at);
  CREATE INDEX studio_cron_firings_by_run ON studio_cron_firings (run_id);
  CREATE INDEX studio_cron_cleanup_pending ON studio_cron_firings (state) WHERE on_run_completed = 'delete' AND cleaned_at IS NULL;
  CREATE TABLE studio_cron_processes (
    process text PRIMARY KEY,
    server text NOT NULL,
    seen_at bigint NOT NULL
  );
  CREATE FUNCTION studio_cron_run_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    run studio_runs;
  BEGIN
    IF TG_OP = 'DELETE' THEN run := OLD; ELSE run := NEW; END IF;
    UPDATE studio_cron_firings SET run_id = COALESCE(run_id, run.id),
      cleanup_thread_id = COALESCE(cleanup_thread_id, (SELECT thread_id FROM studio_run_links WHERE run_id = run.id)),
      cleanup_ready_at = CASE WHEN run.status IN ('succeeded', 'failed', 'cancelled') THEN run.updated_at ELSE NULL END
    WHERE on_run_completed = 'delete' AND cleaned_at IS NULL AND (run.status IN ('succeeded', 'failed', 'cancelled') OR cleanup_ready_at IS NOT NULL)
      AND (run_id = run.id OR (run_id IS NULL AND (cleanup_thread_id = (SELECT thread_id FROM studio_run_links WHERE run_id = run.id)
        OR idempotency_key IN (SELECT key FROM studio_idempotency WHERE resource_id = run.id))));
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER studio_cron_run_settled AFTER UPDATE OF status ON studio_runs
    FOR EACH ROW EXECUTE FUNCTION studio_cron_run_evidence();
  CREATE TRIGGER studio_cron_run_retained BEFORE DELETE ON studio_runs
    FOR EACH ROW EXECUTE FUNCTION studio_cron_run_evidence();
`;
