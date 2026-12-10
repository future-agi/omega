// The command behind the trajectory output block: trajectory.ts against a model that skips the
// policy check, played from recorded OpenAI replies.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { SKIPS_POLICY } from "./trajectory-replies.ts";
import { main as example } from "./trajectory.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: SKIPS_POLICY }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
