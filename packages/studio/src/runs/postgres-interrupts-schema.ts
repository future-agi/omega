// The interrupt tables of the Postgres run store: the rows of interrupts/interrupt-store.ts (one per pause that waits on a
// person) and its event stream, column for column, so a pause raised through one replica is listed, read, streamed and
// decided through any other. Times and ids are `text COLLATE "C"`, so ordering is byte-wise as in SQLite. `seq` is the
// stream position (SQLite's AUTOINCREMENT); `delivery_json` is the answer a decision handed to a tool call that waits in
// another replica's attempt, which that replica reads from the row.

export const INTERRUPTS_MIGRATION = `
  CREATE TABLE studio_interrupts (
    id text COLLATE "C" PRIMARY KEY,
    run_id text COLLATE "C" NOT NULL,
    kind text NOT NULL,
    key text NOT NULL,
    status text NOT NULL,
    checkpoint_id text NOT NULL,
    body_json text NOT NULL,
    claim_id text,
    resolution_json text,
    delivery_json text,
    created_at text COLLATE "C" NOT NULL,
    updated_at text COLLATE "C" NOT NULL
  );
  CREATE INDEX studio_interrupts_by_run ON studio_interrupts (run_id);
  CREATE INDEX studio_interrupts_by_status ON studio_interrupts (status);
  CREATE TABLE studio_interrupt_events (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL,
    interrupt_id text COLLATE "C" NOT NULL,
    at text NOT NULL,
    row_json text NOT NULL
  );
  CREATE INDEX studio_interrupt_events_by_interrupt ON studio_interrupt_events (interrupt_id);
`;
