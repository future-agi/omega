// DeclinedWriteEnforcementOptions: under an auto-approving edit posture a file edit to a declined
// path is refused too; a command whose writes cannot be resolved is refused while any decline
// stands; replacing a directory reaches the declined file inside it; the full-access posture passes
// everything through; and every refusal is reported.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeclinedWriteLedger,
  withDeclinedWriteEnforcement,
  type ToolApprovalRequest
} from "@omega/core";

export async function main() {
  const root = mkdtempSync(join(tmpdir(), "omega-decline-options-"));
  mkdirSync(join(root, "docs"));
  let posture: "ask" | "auto-edit" | "full-access" = "ask";
  const refusals: string[] = [];
  const operatorAsked: string[] = [];
  const approve = withDeclinedWriteEnforcement<void>({
    ledger: createDeclinedWriteLedger([], root),
    root,
    shouldEnforce: () => posture !== "full-access", // (1)
    fileEditsAutoApproved: () => posture === "auto-edit", // (2)
    onRefused: ({ toolName, paths }) => refusals.push(`${toolName} ${paths.length} path(s)`), // (3)
    inner: (request: ToolApprovalRequest) => {
      operatorAsked.push(String(request.toolName));
      const declines = request.toolName === "file_write";
      return declines ? { approved: false, reason: "No.", reviewerId: "ana" } : { approved: true };
    }
  });
  const ask = async (toolName: string, args: Record<string, string>) => {
    const request = { id: toolName, toolName, callId: toolName, arguments: args, reason: "" };
    return (await approve(request, undefined)).approved ? "ran" : "refused";
  };

  const results: Record<string, string> = {};
  results.declined = await ask("file_write", { path: "docs/notes.txt", content: "v1" });
  results.otherFile = await ask("bash", { command: "echo ok > other.txt" });
  results.unknownEffects = await ask("bash", { command: "python3 -c 'print(1)'" }); // (4)
  results.replaceDir = await ask("bash", { command: "rm -rf docs" });
  posture = "auto-edit";
  results.editUnasked = await ask("edit_file", { path: "docs/notes.txt" });
  posture = "ask";
  results.editAsked = await ask("edit_file", { path: "docs/notes.txt" }); // (5)
  results.shellAfterApproval = await ask("bash", { command: "echo v2 > docs/notes.txt" });
  posture = "full-access";
  results.fullAccess = await ask("bash", { command: "echo v3 > docs/notes.txt" });
  return { results, refusals, operatorAsked };
}

if (process.argv[1] === import.meta.filename) {
  const { results, refusals, operatorAsked } = await main();
  for (const [call, outcome] of Object.entries(results)) console.log(`${call}: ${outcome}`);
  console.log(`refusal hook: ${refusals.join("; ")}`);
  console.log(`operator asked: ${operatorAsked.join(", ")}`);
}
