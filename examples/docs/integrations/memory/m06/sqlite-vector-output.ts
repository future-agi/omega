// The command behind the sqlite-vector page's output block: runs sqlite-vector.ts against a
// database file in a temporary directory, then removes the directory. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./sqlite-vector.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-vector-"));
  try {
    return await example(join(dir, "omega-memory.db"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
