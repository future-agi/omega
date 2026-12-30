// The command behind the Checkpoint blocks of "Plan, execute and check". `checkpoint.ts <step>`
// runs that step's file against scripted OpenAI replies (no key, no network) and prints what the
// step prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { type RecordedRequest, withRoutedReplay } from "@future-agi/omega-core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main as step1 } from "./01-fixed-plan.ts";
import { main as step2 } from "./02-check-each-answer.ts";
import { main as step3 } from "./03-reflect.ts";
import { main as step4 } from "./04-split-the-work.ts";
import { main as step5 } from "./05-skeptic.ts";
import { MISSING_420, replies, type Script } from "./replies.ts";

/** Each step's script for the scripted replies, and the function that runs it. */
export const STEPS: Readonly<Record<string, readonly [Script, () => Promise<unknown>]>> = {
  "1": [{}, () => step1()],
  "2": [{}, () => step2()],
  "3": [{}, () => step3()],
  "4": [{ retry: MISSING_420 }, () => step4()],
  "5": [{}, () => step5()]
};

export async function main(
  step = process.argv[2] ?? "1"
): Promise<{ result: unknown; requests: readonly RecordedRequest[] }> {
  const entry = STEPS[step];
  if (entry === undefined) {
    throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  }
  const [script, run] = entry;
  return withRoutedReplay(MODELS.openai, replies(script), run);
}

if (process.argv[1] === import.meta.filename) await main();
