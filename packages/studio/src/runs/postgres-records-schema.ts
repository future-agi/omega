// Migration 2 of the Postgres run store (A7 slice b): threads and their run links, the Idempotency-Key and write-key
// stores and the run notice queue, mirroring the SQLite tables column for column (threads/thread-store.ts,
// threads/idempotency.ts, idempotency/write-keys.ts, threads/deleted-thread-ids.ts, store/dev-store.ts). Times, keys and
// ids are `text COLLATE "C"`, so comparing and ordering them is byte-wise as in SQLite, whatever the database's locale.
// `seq` stands for SQLite's rowid where an order is "the order rows were written".

export const RECORDS_MIGRATION = `
  CREATE TABLE studio_threads (
    seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    id text COLLATE "C" PRIMARY KEY,
    entry_id text,
    name text NOT NULL,
    metadata_json text NOT NULL,
    model text DEFAULT NULL,
    created_at text COLLATE "C" NOT NULL,
    updated_at text COLLATE "C" NOT NULL,
    ttl_json text
  );
  CREATE TABLE studio_run_links (
    seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    run_id text COLLATE "C" PRIMARY KEY,
    thread_id text,
    entry_id text,
    created_at text COLLATE "C" NOT NULL
  );
  CREATE INDEX studio_run_links_by_thread ON studio_run_links (thread_id);
  CREATE INDEX studio_run_links_by_entry ON studio_run_links (entry_id, run_id);
  CREATE TABLE studio_deleted_thread_ids (
    thread_id text COLLATE "C" PRIMARY KEY,
    deleted_at text COLLATE "C" NOT NULL
  );
  CREATE TABLE studio_idempotency (
    key text COLLATE "C" PRIMARY KEY,
    fingerprint text NOT NULL,
    resource text,
    resource_id text,
    status integer,
    created_at text COLLATE "C" NOT NULL,
    expires_at text COLLATE "C" NOT NULL
  );
  CREATE INDEX studio_idempotency_by_resource ON studio_idempotency (resource_id);
  CREATE TABLE studio_write_keys (
    key text COLLATE "C" PRIMARY KEY,
    fingerprint text NOT NULL,
    status integer,
    body_json text,
    receipt_id text,
    created_at text COLLATE "C" NOT NULL,
    expires_at text COLLATE "C" NOT NULL
  );
  CREATE TABLE studio_run_notices (
    notice_id text COLLATE "C" PRIMARY KEY,
    run_id text COLLATE "C" NOT NULL,
    attempt integer NOT NULL,
    environment text NOT NULL,
    body text NOT NULL,
    state text NOT NULL,
    tries integer NOT NULL DEFAULT 0,
    next_try_at text COLLATE "C" NOT NULL,
    last_status integer,
    last_code text,
    event_id text,
    webhook_status text,
    created_at text COLLATE "C" NOT NULL,
    settled_at text COLLATE "C",
    kind text NOT NULL DEFAULT 'end',
    UNIQUE (run_id, attempt, kind)
  );
  CREATE INDEX studio_run_notices_due ON studio_run_notices (state, environment, next_try_at);
`;
