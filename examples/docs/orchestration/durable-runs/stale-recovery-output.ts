// The command behind the stale-recovery example's output block: what each worker dispatched, and
// the run record afterwards. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./stale-recovery.ts";

export async function main() {
  const result = await example();
  const { idle, rescue, record } = result;
  console.log(`worker-b without recovery: dispatched ${idle.dispatched}`);
  console.log(`worker-b with recoverStaleAfterMs: 0: dispatched ${rescue.dispatched}`);
  for (const checkpoint of record.checkpoints) {
    const by = checkpoint.metadata?.recoveredByWorkerId;
    console.log(`  checkpoint: ${checkpoint.status}, "${checkpoint.reason}" by ${String(by)}`);
  }
  console.log(`run: ${record.status}, assigned to ${String(record.metadata?.assignedWorkerId)}`);
  console.log(`output: ${String(record.output?.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
