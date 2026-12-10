// Fix for terminal_exec refusing a shell line: let terminal_exec run whole lines with bash, as the
// shell tool does. The model can also split the line into `command` and `args` itself.
import { createFullAccessAgentToolkit, LocalSandbox, runAgent } from "@omega/core";

export async function main(root: string) {
  const { tools } = createFullAccessAgentToolkit({
    fullAccess: false,
    terminalExecShellLines: "shell" // (1)
  });
  return runAgent(
    { name: "Workspace helper", instructions: "Answer with the command's output.", model: "openai:gpt-4o-mini", tools },
    "How many entries does the workspace have? Use one shell line.",
    {
      sandboxFactory: () => new LocalSandbox({ mode: "local", root }),
      approveTool: (request) => ({ approved: request.toolName === "terminal_exec" }) // (2)
    }
  );
}
