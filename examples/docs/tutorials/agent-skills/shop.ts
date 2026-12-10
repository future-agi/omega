// The sample database the analyst answers from: a shop's orders in one SQLite file, built with
// node:sqlite (Node.js 22.13 and later), so the tutorial needs no database server.
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SHOP_SQL = `
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('paid', 'refunded', 'cancelled')),
  placed_on TEXT NOT NULL
);
INSERT INTO orders VALUES
  (1001, 'Ada', 24900, 'paid', '2026-03-02'), (1002, 'Grace', 8900, 'paid', '2026-03-05'),
  (1003, 'Alan', 24900, 'refunded', '2026-03-09'), (1004, 'Ada', 3900, 'paid', '2026-03-14'),
  (1005, 'Katherine', 1200, 'cancelled', '2026-03-21'),
  (1006, 'Grace', 24900, 'paid', '2026-04-02');
`;

/** Create the shop database at `path`, replacing any earlier copy, and return the path. */
export function createShop(path = ".omega/agent-skills/shop.sqlite") {
  rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SHOP_SQL);
  db.close();
  return path;
}

/** Run one query on a read-only connection and return its rows as JSON values. */
export function readRows(path: string, sql: string): Record<string, string | number | null>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) =>
      Object.fromEntries(Object.entries(row).map(([column, value]) => [
        column,
        typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? "<blob>" : value
      ]))
    );
  } finally {
    db.close();
  }
}

export async function main() {
  console.log(`created ${createShop()}`);
}

if (process.argv[1] === import.meta.filename) await main();
