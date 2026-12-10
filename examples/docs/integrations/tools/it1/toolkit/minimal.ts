// The built-in toolkit page's minimal example: an agent with the toolkit's file and shell tools,
// in a sandbox rooted at a workspace directory, asking before each write.
import { createFullAccessAgentToolkit, LocalSandbox, runAgent } from "@omega/core";

export async function main(workspace: string) {
  const { tools } = createFullAccessAgentToolkit({ fullAccess: false }); // (1)

  const result = await runAgent(
    {
      name: "Workspace helper",
      instructions: "Use the file tools. Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools
    },
    "Create TODO.md with the line '- ship the docs', then read it back.",
    {
      sandboxFactory: () => new LocalSandbox({ mode: "local", root: workspace }), // (2)
      approveTool: (request) => {
        console.log(`approve ${request.toolName} ${JSON.stringify(request.arguments)}? yes`); // (3)
        return { approved: true };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name} ok=${call.ok}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.cwd());
