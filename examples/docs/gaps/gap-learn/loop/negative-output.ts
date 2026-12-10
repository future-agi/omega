// The command behind the output block of the negative-learning example: it runs the example in a
// new empty directory and removes the directory afterwards.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/loop/negative-output.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./negative.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "negative-"));
  try {
    return await example(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
