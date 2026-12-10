// The managed-revision ledger on the Postgres run store: the SQLite store file's ledger tables (store/revision-work.ts,
// revision-ownership.ts, revision-drain.ts, revision-recovery.ts, revision-tickets.ts, revision-control.ts) column for
// column, in the same schema as the runs they gate, so a gate reads and writes both in ONE transaction. Millisecond times
// are bigint on the database clock (NOW_MS), as studio_runtime_leases.expires_at already is; generations, versions and
// sequences are integer. The leases are the store's one studio_runtime_leases table (migration 1): the ledger fences on the
// same rows that fence runs. The admission ledger is append-only and every admission write needs its ledger row, as the
// SQLite triggers enforce.

export const REVISION_LEDGER_MIGRATION = `
  CREATE TABLE studio_revision_work (
    deployment_id text COLLATE "C" NOT NULL,
    run_id text COLLATE "C" PRIMARY KEY,
    runtime_identity text COLLATE "C" NOT NULL,
    admitted_generation integer NOT NULL,
    attempt_id text COLLATE "C" NOT NULL,
    thread_id text COLLATE "C",
    request_json text NOT NULL,
    revision_digest text COLLATE "C" NOT NULL,
    accepted_at bigint NOT NULL,
    state text NOT NULL CHECK (state IN ('queued','starting','running','resumable','terminal','cancelled')),
    terminal_at bigint
  );
  CREATE INDEX studio_revision_work_state ON studio_revision_work (deployment_id, state);
  CREATE TABLE studio_thread_admission (
    deployment_id text COLLATE "C" NOT NULL,
    thread_id text COLLATE "C" NOT NULL,
    run_id text COLLATE "C" NOT NULL,
    attempt_id text COLLATE "C" NOT NULL,
    runtime_identity text COLLATE "C" NOT NULL,
    PRIMARY KEY (deployment_id, thread_id)
  );
  CREATE TABLE studio_admission (deployment_id text COLLATE "C" PRIMARY KEY, generation integer NOT NULL, identity text COLLATE "C" NOT NULL);
  CREATE TABLE studio_admission_ledger (
    deployment_id text COLLATE "C" NOT NULL,
    generation integer NOT NULL,
    operation_id text COLLATE "C",
    identity text COLLATE "C" NOT NULL,
    expected_identity text COLLATE "C",
    ticket text,
    binding text,
    PRIMARY KEY (deployment_id, generation),
    UNIQUE (deployment_id, operation_id)
  );
  CREATE TABLE studio_admission_floor (deployment_id text COLLATE "C" PRIMARY KEY, anchor text NOT NULL, floor integer NOT NULL, ticket text NOT NULL);
  CREATE TABLE studio_admission_base (deployment_id text COLLATE "C" PRIMARY KEY, generation integer NOT NULL, identity text COLLATE "C" NOT NULL);
  CREATE FUNCTION studio_admission_ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'append-only ledger'; END $$;
  CREATE TRIGGER studio_admission_ledger_update BEFORE UPDATE OR DELETE ON studio_admission_ledger
    FOR EACH ROW EXECUTE FUNCTION studio_admission_ledger_append_only();
  CREATE FUNCTION studio_admission_ledgered() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM studio_admission_ledger l WHERE l.deployment_id = NEW.deployment_id AND l.generation = NEW.generation
      AND l.identity = NEW.identity) THEN RAISE EXCEPTION 'unledgered revision admission'; END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER studio_admission_ledgered BEFORE INSERT OR UPDATE ON studio_admission
    FOR EACH ROW EXECUTE FUNCTION studio_admission_ledgered();
  CREATE TABLE studio_revision_obligations (
    deployment_id text COLLATE "C" NOT NULL,
    runtime_identity text COLLATE "C" NOT NULL,
    kind text NOT NULL CHECK (kind IN ('notice','continuation','cleanup')),
    object_id text COLLATE "C" NOT NULL,
    state text NOT NULL CHECK (state IN ('pending','settled')),
    PRIMARY KEY (deployment_id, runtime_identity, kind, object_id)
  );
  CREATE TABLE studio_revision_sidecars (identity text COLLATE "C" PRIMARY KEY, deployment_id text COLLATE "C" NOT NULL, sidecars text NOT NULL);
  CREATE TABLE studio_notice_claims (notice_id text COLLATE "C" PRIMARY KEY, deployment_id text COLLATE "C" NOT NULL, runtime_identity text COLLATE "C" NOT NULL);
  CREATE TABLE studio_notice_config (deployment_id text COLLATE "C" PRIMARY KEY, runtime_identity text COLLATE "C" NOT NULL, signature text NOT NULL);
  CREATE TABLE studio_revision_recoveries (
    deployment_id text COLLATE "C" NOT NULL,
    old_identity text COLLATE "C" NOT NULL,
    replacement_identity text COLLATE "C" NOT NULL UNIQUE,
    revision_digest text COLLATE "C" NOT NULL,
    container_id text COLLATE "C" NOT NULL,
    death_receipt_id text COLLATE "C" NOT NULL UNIQUE,
    expected_generation integer NOT NULL,
    resulting_generation integer NOT NULL,
    kind text NOT NULL CHECK (kind IN ('admission','drain')),
    completed_at bigint NOT NULL,
    PRIMARY KEY (deployment_id, old_identity)
  );
  CREATE TABLE studio_revision_barrier (
    deployment_id text COLLATE "C" PRIMARY KEY,
    switch_id text COLLATE "C" NOT NULL,
    expected_generation integer NOT NULL,
    old_identity text COLLATE "C" NOT NULL,
    state text NOT NULL CHECK (state IN ('holding','released')),
    deadline_at bigint NOT NULL
  );
  CREATE TABLE studio_admission_tickets (
    deployment_id text COLLATE "C" NOT NULL,
    request_id text COLLATE "C" NOT NULL,
    switch_generation integer NOT NULL,
    runtime_identity text COLLATE "C" NOT NULL,
    state text NOT NULL CHECK (state IN ('pending','consumed','cancelled')),
    created_at bigint NOT NULL,
    deadline_at bigint NOT NULL,
    run_id text COLLATE "C",
    PRIMARY KEY (deployment_id, request_id)
  );
  CREATE TABLE studio_deployment_control (
    deployment_id text COLLATE "C" PRIMARY KEY,
    version integer NOT NULL,
    mode text NOT NULL CHECK (mode IN ('running','stopped','emergency')),
    actor text NOT NULL,
    reason text,
    changed_at bigint NOT NULL
  );
  CREATE TABLE studio_stop_cancellations (
    deployment_id text COLLATE "C" NOT NULL,
    run_id text COLLATE "C" NOT NULL,
    attempt_id text COLLATE "C" NOT NULL,
    receipt_id text COLLATE "C" NOT NULL UNIQUE,
    state text NOT NULL CHECK (state IN ('pending','settled')),
    PRIMARY KEY (deployment_id, run_id, attempt_id)
  );
`;

/** The operation identifiers recorded with committed deployment control writes. */
export const DEPLOYMENT_CONTROL_WRITES_MIGRATION = `
  CREATE TABLE studio_deployment_control_writes (
    deployment_id text COLLATE "C" NOT NULL,
    operation_id text COLLATE "C" NOT NULL,
    version integer NOT NULL,
    PRIMARY KEY (deployment_id, operation_id)
  );
`;
