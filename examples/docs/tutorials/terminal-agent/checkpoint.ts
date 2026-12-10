// The command behind the tutorial's Checkpoint blocks. `checkpoint.ts <step>` writes the greet project
// in a new temporary directory, types the lines of steps 1 to <step> into `omega chat --json` with the
// scripted model playing the LLM, prints what <step> did, and deletes the directory. From the
// repository root:
//   node --import tsx examples/docs/tutorials/terminal-agent/checkpoint.ts 3
import { STEPS, cleanUp, describeStep, runSession } from "./session.ts";

export async function main(step = Number(process.argv[2] ?? "1")) {
  if (!STEPS.some((s) => s.step === step)) throw new Error(`No tutorial step ${step}; the steps are 1 to ${STEPS.length}.`);
  // Checkpoints always use the scripted model, whatever OMEGA_LIVE_MODEL says.
  const run = await runSession(step, "");
  try {
    const lines = describeStep(step, run);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    cleanUp(run);
  }
}

if (process.argv[1] === import.meta.filename) await main();
