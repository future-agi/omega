// The command behind the wait example's output block: what the parked run waits for, the resumed
// run's output, and how often the step before the wait ran. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./wait.ts";

export async function main() {
  const result = await example();
  const { parked, answered } = result;
  const pending = (parked.output as { waiting: { kind: string; resumeKey: string; reason: string } }).waiting;
  console.log(`first run: ${parked.status}, ${pending.kind} key ${pending.resumeKey}`);
  console.log(`  reason: ${pending.reason}`);
  console.log(`resumed run: ${answered.status}, output ${JSON.stringify(answered.output)}`);
  const asked = answered.steps.filter((step) => step.nodeId === "ask").length;
  console.log(`ask step records: ${asked}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
