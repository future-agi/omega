// The command behind the tool-interrupt example's output block. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./tool-interrupt.ts";

export async function main() {
  const result = await example();
  const { parked, answered, refunds } = result;
  const pending = (parked.output as { waiting: { kind: string; resumeKey: string; input: { ask: string } } }).waiting;
  console.log(`first run: ${parked.status}, ${pending.kind} key ${pending.resumeKey}`);
  console.log(`  asks: ${pending.input.ask}`);
  console.log(`resumed run: ${answered.status}, output ${JSON.stringify(answered.output)}`);
  console.log(`refunds made: ${refunds.length}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
