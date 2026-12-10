// The command behind the declined-write agent's output block: it runs the example against the
// recorded model turns its test uses (no key, no network) and prints what the example prints. From
// the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-os/guards/decline-agent-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { main as example } from "./decline-agent.ts";
import { MODEL, responder } from "./decline-agent-replies.ts";

export async function main() {
  const { result } = await withRoutedReplay(MODEL, responder(), () => example(MODEL));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
