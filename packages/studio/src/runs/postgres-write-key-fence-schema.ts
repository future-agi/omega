// Migration 15 of the Postgres run store: the database's clock and a fence for the write keys (postgres-run-keys.ts). `fence` is
// taken from an increasing sequence when a key is reserved, so a reservation (created_at and fence) names one holder: a takeover
// gives the key a higher fence, and the first holder's store write, checked against its row in the write's own transaction, is
// refused. `staged_at` is when the database staged a receipt, so the grace a stopped server's receipt waits is judged on the
// database's clock, whatever a server's own says.

export const WRITE_KEY_FENCE_MIGRATION = `
  CREATE SEQUENCE studio_write_key_fence;
  ALTER TABLE studio_write_keys ADD COLUMN fence bigint;
  ALTER TABLE studio_receipt_outbox ADD COLUMN staged_at timestamptz NOT NULL DEFAULT clock_timestamp();
`;
