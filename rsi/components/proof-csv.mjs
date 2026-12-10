// proof-csv - stable CSV encoding for RSI proof artifacts.
//
// Proof CSVs are reviewed by humans and simple line-oriented tools. Keep one
// physical line per logical row; compact long verifier output before quoting.

import { fileURLToPath } from "node:url";

export const PROOF_CSV_PROTOCOL = "omega-proof-csv/v0";

export function normalizeCsvCell(value = "") {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

export function csvEscape(value = "") {
  return "\"" + normalizeCsvCell(value).replace(/"/g, "\"\"") + "\"";
}

export function rowsToCsv(rows = [], columns = []) {
  return [
    columns.map(csvEscape).join(","),
    ...rows.map((row) => columns.map((column) => csvEscape(row && row[column])).join(",")),
  ].join("\n") + "\n";
}

export function csvHasOnePhysicalLinePerRow(csvText = "", expectedRows = 0) {
  const lines = String(csvText || "").split("\n").filter((line) => line.length > 0);
  return lines.length === Math.max(0, Number(expectedRows) || 0) + 1 && lines.every((line) => !/[\r\n]/.test(line));
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[proof-csv-selftest] FAIL " + name);
    }
  };

  ok("normalizes newlines and tabs", normalizeCsvCell("a\nb\tc\r\nd") === "a b c d");
  ok("escapes quotes", csvEscape('a "b"') === '"a ""b"""');
  const csv = rowsToCsv([{ a: "x\ny", b: 'z "q"' }], ["a", "b"]);
  ok("rowsToCsv is one physical row per logical row", csvHasOnePhysicalLinePerRow(csv, 1));
  ok("rowsToCsv preserves escaped quotes", /"z ""q"""/.test(csv));

  console.log("[proof-csv-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) runSelftest();
