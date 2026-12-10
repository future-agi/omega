// The smallest declined-write example: the operator declines a file write, and a shell line that
// would write the same file is refused before anyone is asked again.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeclinedWriteLedger,
  withDeclinedWriteEnforcement,
  type ToolApprovalRequest
} from "@omega/core";

export async function main() {
  const root = mkdtempSync(join(tmpdir(), "omega-decline-"));
  const asked: string[] = [];
  const operator = (request: ToolApprovalRequest) => { // (1)
    asked.push(String(request.toolName));
    return { approved: false, reason: "Not that file.", reviewerId: "ana" };
  };
  const approve = withDeclinedWriteEnforcement<void>({
    ledger: createDeclinedWriteLedger([], root), // (2)
    root,
    inner: operator
  });
  const ask = (toolName: string, args: Record<string, string>) =>
    approve({ id: toolName, toolName, callId: toolName, arguments: args, reason: "" }, undefined);

  const first = await ask("file_write", { path: "notes.txt", content: "Release 2.5" });
  const second = await ask("bash", { command: "echo 'Release 2.5' > ./notes.txt" }); // (3)
  console.log(`file_write: ${first.approved ? "ran" : "declined"} by ${first.reviewerId}`);
  console.log(`bash: ${second.approved ? "ran" : "refused"} by ${second.reviewerId}`);
  console.log(`operator was asked about: ${asked.join(", ")}`);
  return { first, second, asked };
}

if (process.argv[1] === import.meta.filename) await main();
