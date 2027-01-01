// The command behind the Checkpoint blocks of "Build a supervisor with specialist agents".
// `checkpoint.ts <step>` runs that step's file against recorded OpenAI replies (no key, no network)
// and prints what the step prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import {
  type RecordedRequest,
  type ReplayExchange,
  type Responder,
  withReplay,
  withRoutedReplay
} from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-route-to-a-specialist.ts";
import { main as step2 } from "./02-delegate-to-a-society.ts";
import { main as step3 } from "./03-admit-the-lanes.ts";
import { main as step4 } from "./04-one-budget.ts";
import { main as step5 } from "./05-teams-of-teams.ts";
import { main as step6 } from "./06-supervisor-round-trip.ts";
import { admissionResponder, delegationResponder, MODEL, STEP1, STEP6, treeResponder } from "./replies.ts";

type Replies = readonly ReplayExchange[] | Responder;

/** Each step's recorded replies (an ordered list, or a responder) and the function that runs it. */
export const STEPS: Readonly<Record<string, readonly [Replies, () => Promise<unknown>]>> = {
  "1": [STEP1, () => step1()],
  "2": [delegationResponder(), () => step2()],
  "3": [admissionResponder(), () => step3()],
  "4": [delegationResponder(), () => step4()],
  "5": [treeResponder(), () => step5()],
  "6": [STEP6, () => step6()]
};

export async function main(step = process.argv[2] ?? "1"): Promise<{ result: unknown; requests: readonly RecordedRequest[] }> {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const [replies, run] = entry;
  return typeof replies === "function" ? withRoutedReplay(MODEL, replies, run) : withReplay({ exchanges: replies }, run);
}

if (process.argv[1] === import.meta.filename) await main();
