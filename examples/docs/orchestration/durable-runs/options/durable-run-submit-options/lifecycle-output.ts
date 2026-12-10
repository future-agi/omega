// The command behind the lifecycle example's output block: it runs the example against the same
// recorded reply its test uses (no key, no network) and prints each run's status. Run ids are
// replaced with <id>. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./lifecycle.ts";

export async function main() {
  const exchanges = [replyExchange(MODELS.openai, { text: "Order 88 is refunded." }, {
    userIncludes: ["Refund order 88: fraud check passed."]
  })];
  const { result } = await withReplay({ exchanges }, example);
  const { held, released, parked, cancelled, refused } = result;
  console.log(`held: ${held.status}, "${held.checkpoints[0]!.reason}", ticket ${String(held.metadata?.ticket)}`);
  console.log(`released: ${released.status}, input "${String(released.input.input)}"`);
  const steps = released.checkpoints.map((checkpoint) => `${checkpoint.status} (${checkpoint.reason})`);
  console.log(`  checkpoints: ${steps.join(", ")}`);
  console.log(`  output: ${String(released.output?.content)}`);
  console.log(`parked: ${parked.status}; cancelled: ${cancelled.status}`);
  console.log(`wait-for-input on a running run: ${refused.replace(/durable_run_\S+/, "<id>")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
