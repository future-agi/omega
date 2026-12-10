// The command behind the approval example's output block: what the first run waits for, what the
// resumed run recorded, and which release tools ran. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./approval.ts";

export async function main() {
  const result = await example();
  const { waiting, resumed, actions } = result;
  const pending = (waiting.output as { waiting: { kind: string; approvalId: string; reason: string } }).waiting;
  console.log(`first run: ${waiting.status}, ${pending.kind} id ${pending.approvalId}`);
  console.log(`  reason: ${pending.reason}`);
  const decided = (resumed.output as { approval: { approved: boolean; reason: string } }).approval;
  console.log(`resumed run: ${resumed.status}, approved=${decided.approved}, reason "${decided.reason}"`);
  console.log(`tools that ran: ${actions.join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
