// Tutorial "Build a governed coding agent", step 1: the agent gets the built-in file and shell
// tools, and every one of them acts through a sandbox rooted at the project. With no approval
// handler, the agent can read but cannot change anything or run anything.
import {
  LocalSandbox,
  createFullAccessAgentToolkit,
  createOmega,
  createProviderFromModel,
  type ToolApprovalHandler,
  type ToolResult
} from "@future-agi/omega-core";
import { createProject } from "./project.ts";

export const TASK = "test.mjs fails. Find the bug in src/, fix it, and run the test again.";
export const CODER_TOOLS = ["file_list", "file_read", "grep", "edit_file", "shell"];

export function codingSandbox(root: string) {
  return new LocalSandbox({
    mode: "local",
    root, // (1)
    inheritEnv: false, // (2)
    commandApproval: {}, // (3)
    confineShell: "auto", // (4)
    timeoutMs: 30_000
  });
}

export function codingApp(root: string, model: string, approveTool?: ToolApprovalHandler) {
  const toolkit = createFullAccessAgentToolkit({
    fullAccess: false, // (5)
    enableForge: false,
    enableCompose: false,
    allowNetwork: false,
    loginShell: false
  });
  return createOmega({
    providers: [createProviderFromModel(model)],
    tools: toolkit.tools,
    sandboxFactory: () => codingSandbox(root), // (6)
    ...(approveTool !== undefined ? { approveTool } : {}),
    agents: [
      {
        id: "coder",
        name: "Coder",
        instructions:
          "You fix bugs. Read the code, run `node test.mjs`, make the smallest change that fixes " +
          "the bug, then run the test again. Answer in one sentence.",
        model,
        tools: CODER_TOOLS // (7)
      }
    ],
    defaultAgent: "coder"
  });
}

export async function main(model = "openai:gpt-6-luna", root?: string) {
  const project = root ?? (await createProject());
  const result = await codingApp(project, model).run(TASK);
  for (const call of result.toolResults) console.log(describeCall(call));
  console.log(`answer: ${result.content}`);
  return result;
}

/** One line per tool call: what it did, or why it was refused. */
export function describeCall(call: ToolResult): string {
  const out = call.content as {
    path?: string; totalLines?: number; replacements?: number;
    exitCode?: number; stdout?: string; stderr?: string; entries?: unknown[];
  };
  if (!call.ok) return `${call.name} refused: ${call.error}`;
  if (call.name === "shell") {
    return `shell exit ${out.exitCode}: ${(out.stdout || out.stderr || "").trim()}`;
  }
  if (call.name === "file_read") return `file_read ${out.path} (${out.totalLines} line)`;
  if (call.name === "edit_file") return `edit_file ${out.path} (${out.replacements} replacement)`;
  return `${call.name}: ${JSON.stringify(call.content).slice(0, 80)}`;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
