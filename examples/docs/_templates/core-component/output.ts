// Template: the command behind an output block. A docs example reaches a vendor only through wire
// replay, which runs inside a test, so a page cannot `output-of` the example itself. This script
// runs the example under the same recorded responses and prints what the example prints, and the
// page's `<!-- output-of: ... -->` marker re-runs it in CI. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
// Copy it next to your example as <slug>-output.ts, with a test that imports it.
import { withReplay } from "../../_shared/replay-fetch.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  const { result } = await withReplay("openai/tool-call", example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
