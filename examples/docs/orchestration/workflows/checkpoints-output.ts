// The command behind the checkpoints example's output block: the failed first run, every checkpoint
// onEvent saved, the resumed run, and every tool call across both runs. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./checkpoints.ts";

export async function main() {
  const result = await example();
  const { first, second, saved, calls } = result;
  console.log(`first run: ${first.status}, ${JSON.stringify(first.output)}`);
  for (const checkpoint of saved) {
    const next = checkpoint.nextNodeIds.length > 0 ? checkpoint.nextNodeIds.join(", ") : "nothing";
    console.log(`  saved: ${checkpoint.phase}, round ${checkpoint.superstep}, next ${next}`);
  }
  console.log(`resumed run: ${second.status}, ${JSON.stringify(second.output)}`);
  const rounds = second.steps.map((step) => `${step.nodeId}@${step.superstep} ${step.status}`);
  console.log(`  steps: ${rounds.join(", ")}`);
  console.log(`tool calls: ${calls.join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
