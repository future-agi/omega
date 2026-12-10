// The command behind the smallest example's output block: runs trip-assistant.ts against the
// recorded replies and prints what it prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { TRIP } from "./replies.ts";
import { main as example } from "./trip-assistant.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: TRIP }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
