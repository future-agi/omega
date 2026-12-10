// A migration of the Postgres run store: each run's policy, mirroring the SQLite table column for column (runs/durability.ts
// studio_run_policies). `policy_json` is the policy as the run was started with it, text byte for byte what the SQLite store
// writes. Ids and times are `text COLLATE "C"`, so comparing and ordering them is byte-wise as in SQLite. The row does not
// refer to studio_runs (as studio_run_links and studio_run_webhooks do not): a run start writes it in one transaction with the
// run's link, and a run's delete removes it with the run.

export const RUN_POLICIES_MIGRATION = `
  CREATE TABLE studio_run_policies (
    run_id text COLLATE "C" PRIMARY KEY,
    policy_json text NOT NULL,
    created_at text COLLATE "C" NOT NULL
  );
`;
