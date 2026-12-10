// The command behind the compaction output block: runs compaction.ts against the recorded replies.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as example } from "./compaction.ts";
import { COMPACTION } from "./replies.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: COMPACTION }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
