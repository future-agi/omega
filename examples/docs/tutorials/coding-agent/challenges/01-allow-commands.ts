// Challenge 1 of the coding-agent tutorial: let the agent run a short list of commands, not
// just the test, and keep refusing everything else.
import { posix } from "node:path";
import type { ToolApprovalDecision, ToolApprovalHandler } from "@future-agi/omega-core";
import type { Decision } from "../02-approval.ts";

export const ALLOWED_COMMANDS = ["node test.mjs", "node --check src/math.mjs", "git diff"];

const approve: ToolApprovalDecision = { approved: true, reviewerId: "project-policy" };
const deny = (reason: string): ToolApprovalDecision => ({
  approved: false,
  reason,
  reviewerId: "project-policy"
});

export function judge(tool: string, args: Record<string, unknown>): ToolApprovalDecision {
  if (tool === "shell") {
    const command = String(args.command ?? "").trim();
    return ALLOWED_COMMANDS.includes(command)
      ? approve
      : deny(`only ${ALLOWED_COMMANDS.join(", ")} may run`);
  }
  if (tool === "edit_file") {
    const path = posix.normalize(String(args.path ?? ""));
    return path.startsWith("src/") ? approve : deny("only files under src/ may change");
  }
  return deny(`${tool} is not allowed`);
}

export function commandListPolicy(onDecision: (decision: Decision) => void): ToolApprovalHandler {
  return (request) => {
    const decision = judge(request.toolName, request.arguments);
    onDecision({
      tool: request.toolName,
      target: String(request.arguments.command ?? request.arguments.path ?? ""),
      approved: decision.approved,
      ...(decision.reason !== undefined ? { reason: decision.reason } : {})
    });
    return decision;
  };
}

export async function main() {
  const commands = [
    "node --check src/math.mjs",
    "git diff",
    "git push",
    "node test.mjs; rm -rf src"
  ];
  const verdicts = commands.map((command) => ({ command, ...judge("shell", { command }) }));
  for (const { command, approved } of verdicts) {
    console.log(`${approved ? "approved" : "denied"}: ${command}`);
  }
  return verdicts;
}

if (process.argv[1] === import.meta.filename) await main();
