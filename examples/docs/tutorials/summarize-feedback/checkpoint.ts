// The command behind the Checkpoint blocks of "Summarize a week of feedback".
// `checkpoint.ts <step>` runs that step against recorded OpenAI replies (no key, no network) and
// prints what the step prints. Step 5 writes its checkpoint file to a temporary directory, and its
// recorded replies make fb-06's first model call fail with a 503.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordedRequest } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-summarize-one.ts";
import { main as step2 } from "./02-fan-out.ts";
import { main as step3 } from "./03-reduce.ts";
import { main as step4 } from "./04-escalate.ts";
import { main as step5 } from "./05-recover.ts";
import { withModel, type ModelScript } from "./replies.ts";

/** Run `run` in a new temporary directory, and remove the directory afterwards. */
export async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "omega-summarize-feedback-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Each step's model requests, its script, and the function that runs it. Every batch summarizes
 * ten items, and fb-03's first reply gets a repair turn: eleven requests, then one for the digest.
 */
export const STEPS: Readonly<Record<string, readonly [number, ModelScript, () => Promise<unknown>]>> = {
  "1": [2, {}, () => step1()],
  "2": [11, {}, () => step2()],
  "3": [12, {}, () => step3()],
  "4": [12, {}, () => step4()],
  // Before the failure: fb-01 to fb-08 (fb-06's call fails). After it: fb-06, fb-09, fb-10, the digest.
  "5": [13, { failFirst: ["fb-06"] }, () => withTempDir((dir) => step5(dir))]
};

export interface StepRun {
  readonly printed: readonly string[];
  readonly result: unknown;
  readonly requests: readonly RecordedRequest[];
}

export async function runStep(step: string): Promise<StepRun> {
  const entry = STEPS[step];
  if (entry === undefined) {
    throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  }
  const [count, script, run] = entry;
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { lines.push(...args.join(" ").split("\n")); };
  try {
    const { result, requests } = await withModel(count, run, script);
    return { printed: lines, result, requests };
  } finally {
    console.log = log;
  }
}

export async function main(step = process.argv[2] ?? "1") {
  const run = await runStep(step);
  for (const line of run.printed) console.log(line);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
