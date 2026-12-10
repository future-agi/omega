// The command behind the concurrent-writers output block: runs concurrent-writers.ts against a
// file in a temporary directory. From the repository root:
//   node --import tsx <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./concurrent-writers.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-stores-"));
  try {
    return await example(join(dir, "memory.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
