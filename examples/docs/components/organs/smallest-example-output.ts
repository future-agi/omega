// Run smallest-example.ts on the recorded replies and print what it prints, for the page's output
// block. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { SMALLEST } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  delete process.env.OMEGA_LIVE_MODEL;
  return withReplay({ exchanges: SMALLEST }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
