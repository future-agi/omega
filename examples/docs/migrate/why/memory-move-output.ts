// The command behind the output block of the memory guide's "After the move" section: it runs the
// example in a fresh temporary directory, against the scripted replies the test uses, and prints
// what the example prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../_shared/models.ts";
import { withRoutedReplay } from "@omega/core/testing";
import { memoryMove } from "./memory-move-replies.ts";
import { main as example } from "./memory-move.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-memory-move-"));
  try {
    const { result } = await withRoutedReplay(MODELS.openai, memoryMove(), () => example(dir, MODELS.openai));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
