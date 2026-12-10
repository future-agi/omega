// The command behind the benchmarking page's first output block: smallest-example.ts against the
// recorded OpenAI replies, in a scratch directory it removes afterwards.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { SMOKE_REPLIES } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  const outDir = mkdtempSync(join(tmpdir(), "omega-docs-bench-"));
  try {
    const { result } = await withReplay({ exchanges: SMOKE_REPLIES }, () => example(outDir));
    return result;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
