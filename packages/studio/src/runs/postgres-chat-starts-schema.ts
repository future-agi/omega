// A migration of the Postgres run store: the chat start reservation (chat/send.ts), mirroring the SQLite table
// studio_chat_starts column for column (store/dev-store.ts). One row per thread whose chat turn is being started: which
// server holds it, in which process, and the incarnation whose lease says whether that holder is still alive. Ids are
// `text COLLATE "C"`, as the other tables' are, so comparing them is byte-wise whatever the database's locale.

export const CHAT_STARTS_MIGRATION = `
  CREATE TABLE studio_chat_starts (
    thread_id text COLLATE "C" PRIMARY KEY,
    pid integer NOT NULL,
    server text NOT NULL,
    incarnation text
  );
`;
