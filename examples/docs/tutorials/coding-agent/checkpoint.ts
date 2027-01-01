// The command behind the tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs that step's file
// against the model's recorded replies (recorded.ts) in a new temporary directory, prints what the step
// prints, and deletes the directory. The sandbox, the shell, the approval gate, the harness and the
// memory store all run for real. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/coding-agent/checkpoint.ts 1
import { rmSync } from "node:fs";
import { join } from "node:path";
import { withReplay, type ReplayFixture } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-sandbox.ts";
import { main as step2 } from "./02-approval.ts";
import { main as step3 } from "./03-governed.ts";
import { main as step4 } from "./04-audit-trail.ts";
import { main as step5 } from "./05-lessons.ts";
import { createProject, tempDir } from "./project.ts";
import { MODEL, STEP_1, fixingRun } from "./recorded.ts";

type Step = readonly [readonly ReplayFixture[], (dir: string) => Promise<unknown>];

/** Each step's recorded replies, and its `main` run in a temporary directory. */
export const STEPS: Readonly<Record<string, Step>> = {
  "1": [[{ exchanges: STEP_1 }], async (dir) => step1(MODEL, await createProject(join(dir, "project")))],
  "2": [[{ exchanges: fixingRun() }], async (dir) => step2(MODEL, await createProject(join(dir, "project")))],
  "3": [[{ exchanges: fixingRun() }], (dir) => step3(MODEL, dir)],
  "4": [[{ exchanges: fixingRun() }], (dir) => step4(MODEL, dir)],
  "5": [[{ exchanges: fixingRun() }, { exchanges: fixingRun({ lessons: true }) }], (dir) => step5(MODEL, dir)]
};

export async function main(step = process.argv[2] ?? "1") {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const [fixtures, run] = entry;
  const dir = tempDir("omega-coding-checkpoint-");
  try {
    return await withReplay(fixtures, () => run(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
