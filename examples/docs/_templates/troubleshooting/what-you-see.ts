// Template: the command behind a troubleshooting entry's "What you see" block. It produces the real
// error from a recorded vendor response and prints its message, so the entry quotes the exact text
// a reader meets and the page's `output-of` marker re-runs it in CI. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "../../_shared/replay-fetch.ts";
import { main as run } from "./model-provider-401.ts";

export async function main(): Promise<string> {
  const printError = console.error;
  console.error = () => {}; // the example prints its own hint; this script prints only the error
  try {
    await withReplay("openai/unauthorized", run);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    console.error = printError;
  }
  throw new Error("The run did not fail; the fixture should answer 401.");
}

if (process.argv[1] === import.meta.filename) console.log(await main());
