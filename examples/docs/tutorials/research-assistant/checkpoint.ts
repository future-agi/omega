// The command behind the tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs that step's file
// against the recorded web and model (recorded.ts) and prints what the step prints, so each
// Checkpoint's `output-of` marker re-runs it in CI with no key and no network. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/research-assistant/checkpoint.ts 1
import { main as step1 } from "./01-researcher.ts";
import { main as step2 } from "./02-fan-out.ts";
import { main as step3 } from "./03-verified-claims.ts";
import { main as step4 } from "./04-review.ts";
import { MODEL, recordedWeb, withRecordedWeb } from "./recorded.ts";

/** Each step's `main`, run on the recorded model and web. */
export const STEPS: Readonly<Record<string, () => Promise<unknown>>> = {
  "1": () => step1(MODEL, recordedWeb()),
  "2": () => step2(MODEL, recordedWeb()),
  "3": () => step3(MODEL, recordedWeb()),
  "4": () => step4(MODEL, recordedWeb())
};

export async function main(step = process.argv[2] ?? "1") {
  const run = STEPS[step];
  if (run === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  return withRecordedWeb(run);
}

if (process.argv[1] === import.meta.filename) await main();
