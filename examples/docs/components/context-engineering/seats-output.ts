// The command behind the smallest example's output block: runs seats.ts against the recorded replies.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { SEATS } from "./replies.ts";
import { main as example } from "./seats.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: SEATS }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
