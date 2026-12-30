// Challenge 1: refuse any write that touches the customers table, without asking anyone, and send
// every other write to the terminal as before.
import type { ToolApprovalHandler } from "@future-agi/omega-core";
import { terminalApproval } from "../04-approve-every-write.ts";
import { main as analyst, type AnalystOptions } from "../05-analyst.ts";

export function protectCustomers(ask: ToolApprovalHandler): ToolApprovalHandler {
  return (request, context) =>
    /\bcustomers\b/i.test(String(request.arguments.sql))
      ? { approved: false, reason: "Customer records change in the CRM.", reviewerId: "policy" }
      : ask(request, context);
}

export async function main(
  question = "Rename customer 4 to Katherine G. Johnson.",
  options: AnalystOptions = {}
) {
  const approveTool = protectCustomers(options.approveTool ?? terminalApproval());
  return analyst(question, "openai:gpt-6-luna", { ...options, approveTool });
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
