// The sample database: a small shop in one SQLite file, built with node:sqlite (Node.js 22.13 and
// later), so the entry needs no database server.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SHOP_SQL = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL);
CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_usd REAL NOT NULL);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers (id),
  product_id INTEGER NOT NULL REFERENCES products (id),
  quantity INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'shipped', 'refunded', 'cancelled')),
  ordered_at TEXT NOT NULL
);
INSERT INTO customers VALUES
  (1, 'Ada Lovelace', 'UK'), (2, 'Grace Hopper', 'US'),
  (3, 'Alan Turing', 'UK'), (4, 'Katherine Johnson', 'US');
INSERT INTO products VALUES
  (1, 'Espresso machine', 249), (2, 'Grinder', 89), (3, 'Milk frother', 39), (4, 'Descaler', 12);
INSERT INTO orders VALUES
  (1001, 1, 1, 1, 'shipped', '2026-09-01'), (1002, 2, 2, 2, 'shipped', '2026-09-02'),
  (1003, 3, 1, 1, 'shipped', '2026-09-03'), (1004, 1, 3, 2, 'shipped', '2026-09-05'),
  (1005, 4, 4, 5, 'pending', '2026-09-08'), (1006, 2, 1, 1, 'shipped', '2026-09-10'),
  (1007, 3, 4, 3, 'shipped', '2026-09-12'), (1008, 4, 2, 1, 'cancelled', '2026-09-15');
`;

/** Create the shop database at `file` (a fresh temporary folder by default) and return its path. */
export function createShop(file = path.join(mkdtempSync(path.join(tmpdir(), "sql-analyst-")), "shop.sqlite")) {
  rmSync(file, { force: true });
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SHOP_SQL);
  db.close();
  return file;
}
