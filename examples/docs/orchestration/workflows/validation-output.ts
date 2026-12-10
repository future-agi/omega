// The command behind the validation example's output block: it checks the graph with the cycle,
// prints each issue and what parseAgentWorkflow threw, then checks the graph without the cycle.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./validation.ts";

export async function main() {
  const result = await example();
  const show = (issues: typeof result.issues) => {
    for (const issue of issues) console.log(`  ${issue.severity}: ${issue.message}`);
  };
  console.log("with the cycle:");
  show(result.issues);
  console.log(`parseAgentWorkflow threw: ${result.thrown.replace("\n", " ")}`);
  console.log("without the cycle:");
  show(result.fixed);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
