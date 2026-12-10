// Template: the command behind a tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs that
// step's file under recorded responses and prints what the step prints, so each Checkpoint's
// `output-of` marker re-runs it in CI. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { MODELS } from "../../_shared/models.ts";
import { withReplay, type ReplayFixture } from "../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import { main as step1 } from "./01-first-agent.ts";
import { main as step2 } from "./02-add-a-tool.ts";

const answer: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { text: "Omega is an open agent runtime." }, {
      tools: [],
      userIncludes: ["What is Omega?"]
    })
  ]
};

/** Each step's file and the recorded responses it runs against. */
export const STEPS: Readonly<Record<string, readonly [ReplayFixture | string, () => Promise<unknown>]>> = {
  "1": [answer, step1],
  "2": ["openai/tool-call", step2]
};

export async function main(step = process.argv[2] ?? "1") {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const [fixture, run] = entry;
  const { result } = await withReplay(fixture, run);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
