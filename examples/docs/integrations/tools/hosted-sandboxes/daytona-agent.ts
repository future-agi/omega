// An agent whose tools run in a Daytona machine. `createDaytonaSandbox` returns the `Sandbox` that
// `sandboxFactory` hands to every tool as `context.sandbox`; disposing it deletes the machine.
import { runAgent, tool } from "@omega/core";
import type { ModelProvider } from "@omega/core";
import { createDaytonaSandbox, type DaytonaOptions } from "@omega/sandbox-hosted-provider";

export async function main(model: ModelProvider, options: DaytonaOptions = {}) {
  const sandbox = await createDaytonaSandbox(options); // (1)
  const runPython = tool({
    name: "run_python",
    description: "Save a Python program as main.py in the sandbox, run it, and return what it printed.",
    inputSchema: { source: "string" },
    execute: async ({ source }: { source: string }, context) => {
      await context.sandbox.writeFile("main.py", source); // (2)
      const run = await context.sandbox.run({ command: "python3", args: ["main.py"] });
      return { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr };
    }
  });
  try {
    const result = await runAgent(
      { name: "Python helper", instructions: "Run the user's program with run_python and report its output.", model: model.id, tools: [runPython] },
      "Print the squares of 1 to 5 on one line.",
      { providers: [model], sandboxFactory: () => sandbox } // (3)
    );
    const printed = result.toolResults.map((call) => (call.ok ? JSON.stringify(call.content) : `failed: ${call.error}`));
    console.log(`run_python -> ${printed.join(" ")}`);
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await sandbox.dispose?.(); // (4)
  }
}

if (process.argv[1] === import.meta.filename) {
  // Live: the model named by OPENAI_API_KEY; at most 10 calls.
  const { createLiveModel, withCallBudget } = await import("@omega/core/testing");
  await main(withCallBudget(createLiveModel("openai:gpt-4o-mini"), { maxCalls: 10 }));
}
