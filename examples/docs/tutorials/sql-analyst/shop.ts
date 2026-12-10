// The sample database the SQL analyst works on: a small shop in one SQLite file, built with
// node:sqlite (Node.js 22.13 and later), so the tutorial needs no database server.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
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

/** Create the shop database at `path`, replacing any earlier copy, and return the path. */
export function createShop(path = ".omega/shop.sqlite") {
  rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SHOP_SQL);
  db.close();
  return path;
}

/** The shop database at `path`, created with the sample data the first time. */
export function openShop(path = ".omega/shop.sqlite") {
  return existsSync(path) ? path : createShop(path);
}

export async function main() {
  console.log(`created ${createShop()}`);
}

if (process.argv[1] === import.meta.filename) await main();
