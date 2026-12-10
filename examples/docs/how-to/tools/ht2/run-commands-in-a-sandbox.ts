// How-to: run an agent's shell commands in a sandbox. Each `### Step` on the page includes one
// range of this file, in page order.
import {
  createBaselineBashTools,
  DockerSandbox,
  LocalSandbox,
  runAgent,
  type ToolApprovalHandler
} from "@omega/core";

// Step 1: build the sandbox.
export function workspaceSandbox(workspace: string) {
  return new LocalSandbox({
    mode: "local",
    root: workspace, // (1)
    inheritEnv: false, // (2)
    commandApproval: {}, // (3)
    confineShell: "auto", // (4)
    timeoutMs: 30_000
  });
}

// Step 2: give the agent the shell tool.
const bashTools = createBaselineBashTools({ allowNetwork: false, loginShell: false }); // (1)
export const shellTools = bashTools.filter((definition) => definition.name === "shell");

export const logEachCommand: ToolApprovalHandler = (request) => {
  console.log(`$ ${String(request.arguments.command)}`); // (2)
  return { approved: true, reviewerId: "command-log" };
};

// Step 3: run the agent with the sandbox.
export async function main(workspace = process.cwd()) {
  const result = await runAgent(
    {
      name: "Build helper",
      instructions: "Use the shell to answer. Run every command you need in one turn.",
      model: "openai:gpt-4o-mini",
      tools: shellTools
    },
    "Run the tests, delete the build folder, and tell me which deploy token the shell sees.",
    { sandboxFactory: () => workspaceSandbox(workspace), approveTool: logEachCommand } // (1)
  );
  for (const call of result.toolResults) {
    const ran = call.content as { exitCode?: number; stdout?: string };
    console.log(call.ok ? `exit ${ran.exitCode}: ${ran.stdout?.trim()}` : `refused: ${call.error}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

// Variation: run each command in a Docker container instead.
export function containerSandbox(workspace: string, dockerExecutable?: string) {
  return new DockerSandbox({
    mode: "docker",
    image: "node:22-slim", // (1)
    root: workspace,
    network: "none", // (2)
    inheritEnv: false,
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }) // (3)
  });
}

if (process.argv[1] === import.meta.filename) await main();
