// The command behind the backends page's output block: runs switch-backends.ts in a temporary
// directory, then removes it. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./switch-backends.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-switch-"));
  try {
    return await example(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
