// The command behind the output block of the weak-task-to-adaptation example: it runs the example
// against the scripted model host its test uses (no key, no network) and prints what it prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/loop/weak-task-to-adaptation-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { billingHost, MODEL } from "./billing-host.ts";
import { main as example } from "./weak-task-to-adaptation.ts";

export async function main() {
  const host = billingHost();
  const run = await withRoutedReplay(MODEL, host.responder, () => example(host.trainer));
  return { ...run, host };
}

if (process.argv[1] === import.meta.filename) await main();
