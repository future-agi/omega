// The command behind the work-queue output block: the example with its log in a temporary
// directory. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./work-queue.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-queue-output-"));
  try {
    return await example(join(dir, "queue.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
