// The command behind the "Check that it works" block of "Route tickets to specialist agents": it
// runs the example against the recorded replies the test uses, prints what the example prints, and
// then the output of the ticket that matched two branches. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { routedExchanges } from "./route-to-specialists-replies.ts";
import { main as example } from "./route-to-specialists.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: routedExchanges }, () => example());
  const both = result.find((run) => (run.output as { ticket?: string }).ticket === "T-1003");
  console.log(JSON.stringify(both?.output, null, 2));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
