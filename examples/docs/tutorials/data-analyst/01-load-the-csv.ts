// Step 1: load a CSV file into a SQLite table with node:sqlite (Node.js 22.13 and later), then open
// it again read-only. node:sqlite does not read CSV, so this file parses it.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

/** The sample data: orders and revenue per month for three regions. */
export const SALES_CSV = fileURLToPath(new URL("sales.csv", import.meta.url));

/** Split CSV text into rows of fields: commas, double-quoted fields, "" inside quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      rows.push([...row, field]);
      row = [];
      field = "";
    } else if (char !== "\r") field += char;
  }
  if (field !== "" || row.length > 0) rows.push([...row, field]);
  return rows.filter((fields) => fields.some((value) => value !== ""));
}

/** The narrowest SQLite type that holds every value of a column. */
function columnType(values: readonly string[]): "INTEGER" | "REAL" | "TEXT" {
  if (values.every((value) => /^-?\d+$/.test(value))) return "INTEGER";
  if (values.every((value) => value.trim() !== "" && Number.isFinite(Number(value)))) return "REAL";
  return "TEXT";
}

/** What `importCsv` made: the SQLite file, the table, its typed columns and the row count. */
export interface ImportedTable {
  readonly path: string;
  readonly table: string;
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly rows: number;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Load `csv` into a new SQLite file at `path`. The table is named after the CSV file. */
export function importCsv(csv: string, path: string): ImportedTable {
  const [header, ...records] = parseCsv(readFileSync(csv, "utf8"));
  if (header === undefined) throw new Error(`${csv} has no header row.`);
  records.forEach((record, index) => {
    if (record.length !== header.length) {
      const width = `${record.length} fields, not ${header.length}`;
      throw new Error(`Row ${index + 2} of ${csv} has ${width}.`);
    }
  });
  const table = basename(csv).replace(/\.csv$/i, "").replace(/\W+/g, "_"); // (1)
  const columns = header.map((name, i) => ({ name, type: columnType(records.map((r) => r[i]!)) }));

  rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    const typed = columns.map(({ name, type }) => `${quote(name)} ${type}`).join(", ");
    db.exec(`CREATE TABLE ${quote(table)} (${typed})`);
    const slots = header.map(() => "?").join(", ");
    const insert = db.prepare(`INSERT INTO ${quote(table)} VALUES (${slots})`);
    db.exec("BEGIN");
    for (const record of records) {
      insert.run(...record.map((text, i) => (columns[i]!.type === "TEXT" ? text : Number(text))));
    }
    db.exec("COMMIT"); // (2)
  } finally {
    db.close();
  }
  return { path, table, columns, rows: records.length };
}

/** The sample sales table, loaded fresh from sales.csv. */
export function loadSales(path = ".omega/data-analyst/sales.sqlite") {
  return importCsv(SALES_CSV, path);
}

export async function main(path = ".omega/data-analyst/sales.sqlite") {
  const sales = loadSales(path);
  const columns = sales.columns.map(({ name, type }) => `${name} ${type}`).join(", ");
  console.log(`imported ${sales.rows} rows into ${sales.table}: ${columns}`);

  const db = new DatabaseSync(sales.path, { readOnly: true }); // (1)
  try {
    const best = db.prepare("SELECT * FROM sales ORDER BY revenue_usd DESC LIMIT 1").get();
    console.log(`best month: ${best?.region} in ${best?.month}, ${best?.revenue_usd} USD`);
    try {
      db.exec("DELETE FROM sales");
    } catch (error) {
      console.log(`DELETE on the read-only connection: ${(error as Error).message}`);
    }
  } finally {
    db.close();
  }
  return sales;
}

if (process.argv[1] === import.meta.filename) await main();
