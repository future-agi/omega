// The command behind the smallest example's output block: the example under the same recorded
// reply its test uses, with its store in a temporary directory. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { triageExchanges } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-output-"));
  try {
    const storePath = join(dir, "runs.json");
    const { result } = await withReplay({ exchanges: triageExchanges }, () => example(storePath));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
