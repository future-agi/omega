// The command behind the fork example's output block: the original run and the two runs resumed from
// its one waiting checkpoint. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./fork.ts";

export async function main() {
  const result = await example();
  const { original, approved, declined } = result;
  const ran = (run: typeof approved) =>
    run.steps.filter((step) => step.status === "succeeded").map((step) => step.nodeId).join(" -> ");
  console.log(`original: ${original.status}, last checkpoint ${original.checkpoints.at(-1)!.phase}`);
  console.log(`approved: ${approved.status}, ${ran(approved)}, ${JSON.stringify(approved.output)}`);
  console.log(`declined: ${declined.status}, ${ran(declined)}, ${JSON.stringify(declined.output)}`);
  console.log(`distinct run ids: ${new Set([original.id, approved.id, declined.id]).size}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
