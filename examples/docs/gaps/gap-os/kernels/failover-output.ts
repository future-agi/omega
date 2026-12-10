// The command behind the failover example's output block: it runs the example against the recorded
// vendor traffic its test uses (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-os/kernels/failover-output.ts
import { withReplay } from "@omega/core/testing";
import { OUTAGE } from "./failover-replies.ts";
import { main as example } from "./failover.ts";

export async function main() {
  const { result } = await withReplay(OUTAGE, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
