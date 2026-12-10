// Migration 16 of the Postgres run store: the kept outcome of a keyed write whose effect is outside the run store and whose answer
// is stored in a later commit (a thread seed: the bridge writes its checkpoints natively; receipts/write-receipts.ts). The outcome
// (the answer and the receipt id it names) is kept, fenced by the key's reservation, once the effect is written and before the answer
// commits, so a retry with the key after that commit failed answers it instead of writing the effect again. It lives as long as the
// key it was kept under (created_at + 24 hours, on the database's clock).

export const WRITE_OUTCOME_MIGRATION = `
  CREATE TABLE studio_write_outcomes (
    key text COLLATE "C" PRIMARY KEY,
    fingerprint text NOT NULL,
    status integer NOT NULL,
    body_json text NOT NULL,
    receipt_id text,
    expires_at text COLLATE "C" NOT NULL
  );
`;
