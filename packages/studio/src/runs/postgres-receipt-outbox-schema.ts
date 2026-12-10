// Migration 13 of the Postgres run store: the audit receipts a keyed write staged in its own transaction (write-receipts.ts).
// A row is written with the write's rows and its stored answer, so it exists exactly when the write was kept, and is deleted
// when the receipt it holds has been appended to the audit trail. `seq` is the order the receipts were staged in.

export const RECEIPT_OUTBOX_MIGRATION = `
  CREATE TABLE studio_receipt_outbox (
    seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    receipt_id text COLLATE "C" PRIMARY KEY,
    draft_json text NOT NULL,
    created_at text COLLATE "C" NOT NULL
  );
`;
