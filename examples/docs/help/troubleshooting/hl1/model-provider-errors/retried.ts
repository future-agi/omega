// The command behind "Which failures are worth another attempt": it produces every failure on the
// page with the real provider code, and asks `isTransientModelError` about each one.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { isTransientModelError } from "@omega/core";
import { providerStatus } from "./ask.ts";
import { CASES, failureOf } from "./what-you-see.ts";

export async function main() {
  const rows: { name: string; status: string; transient: boolean }[] = [];
  for (const name of CASES) {
    const error = await failureOf(name);
    const status = providerStatus(error);
    const label = status !== undefined ? String(status) : error instanceof Error ? error.name : "?";
    rows.push({ name, status: label, transient: isTransientModelError(error) });
  }
  const width = Math.max(...rows.map((row) => row.name.length));
  console.log(`${"case".padEnd(width)}  status        isTransientModelError`);
  for (const row of rows) console.log(`${row.name.padEnd(width)}  ${row.status.padEnd(12)}  ${row.transient}`);
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
