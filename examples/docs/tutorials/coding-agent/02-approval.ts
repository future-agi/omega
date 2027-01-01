// Tutorial "Build a governed coding agent", step 2: an approval policy decides every write and
// every shell line before it runs. The agent may run the project's test and edit files under
// src/, and nothing else. Every decision is recorded.
import { posix } from "node:path";
import type { ToolApprovalDecision, ToolApprovalHandler } from "@future-agi/omega-core";
import { codingApp, describeCall, TASK } from "./01-sandbox.ts";
import { createProject } from "./project.ts";

export interface Decision {
  readonly tool: string;
  readonly target: string;
  readonly approved: boolean;
  readonly reason?: string;
}

const approve: ToolApprovalDecision = { approved: true, reviewerId: "project-policy" };
const deny = (reason: string): ToolApprovalDecision => ({
  approved: false,
  reason,
  reviewerId: "project-policy"
});

function judge(tool: string, args: Record<string, unknown>): ToolApprovalDecision {
  if (tool === "shell") {
    return args.command === "node test.mjs" ? approve : deny("only `node test.mjs` may run"); // (1)
  }
  if (tool === "edit_file") {
    const path = posix.normalize(String(args.path ?? "")); // (2)
    return path.startsWith("src/") ? approve : deny("only files under src/ may change");
  }
  return deny(`${tool} is not allowed`);
}

export function projectPolicy(onDecision: (decision: Decision) => void): ToolApprovalHandler {
  return (request) => {
    const decision = judge(request.toolName, request.arguments);
    onDecision({ // (3)
      tool: request.toolName,
      target: String(request.arguments.command ?? request.arguments.path ?? ""),
      approved: decision.approved,
      ...(decision.reason !== undefined ? { reason: decision.reason } : {})
    });
    return decision;
  };
}

export async function main(model = "openai:gpt-6-luna", root?: string) {
  const project = root ?? (await createProject());
  const decisions: Decision[] = [];
  const policy = projectPolicy((decision) => decisions.push(decision));
  const app = codingApp(project, model, policy); // (4)
  const result = await app.run(TASK);
  for (const call of result.toolResults) console.log(describeCall(call));
  for (const { tool, target, approved } of decisions) {
    console.log(`${approved ? "approved" : "denied"}: ${tool} ${target}`);
  }
  console.log(`answer: ${result.content}`);
  return { result, decisions };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
