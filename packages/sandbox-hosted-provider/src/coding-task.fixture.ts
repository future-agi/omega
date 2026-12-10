/**
 * Test fixture: a small coding task for an agent whose tools run in a hosted sandbox. The same tools
 * and prompt serve the keyless scripted run and the real-model run, so the two can be compared.
 */
import { runAgent, tool } from "@omega/core";
import type { ModelProvider, Sandbox } from "@omega/core";

export const CODING_PROMPT =
  "Write a Python file squares.py that prints the squares of 1 to 5 on one line separated by spaces, run it with python3, and tell me exactly what it printed.";
export const EXPECTED_OUTPUT = "1 4 9 16 25";
export const SQUARES_SOURCE = "print(*[n * n for n in range(1, 6)])\n";

export const SCRIPTED_TURNS = [
  { content: "", toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "squares.py", content: SQUARES_SOURCE } }] },
  { content: "", toolCalls: [{ id: "c2", name: "run_command", arguments: { command: "python3 squares.py" } }] },
  { content: "", toolCalls: [{ id: "c3", name: "read_file", arguments: { path: "squares.py" } }] },
  `squares.py printed: ${EXPECTED_OUTPUT}`
];

export interface CodingTaskOutcome {
  readonly finalText: string;
  readonly toolLines: string[];
  readonly commandStdout: string;
}

/** Run the task on `model` with `sandbox` behind the tools. The caller owns both. */
export async function runCodingTask(model: ModelProvider, sandbox: Sandbox): Promise<CodingTaskOutcome> {
  const writeFile = tool({
    name: "write_file",
    description: "Write a text file in the workspace.",
    inputSchema: { path: "string", content: "string" },
    execute: async ({ path, content }: { path: string; content: string }, context) => {
      await context.sandbox.writeFile(path, content);
      return { written: path };
    }
  });
  const readFile = tool({
    name: "read_file",
    description: "Read a text file from the workspace.",
    inputSchema: { path: "string" },
    execute: async ({ path }: { path: string }, context) => ({ content: await context.sandbox.readFile(path) })
  });
  const runCommand = tool({
    name: "run_command",
    description: "Run a shell command line in the workspace and return its exit code, stdout and stderr.",
    inputSchema: { command: "string" },
    execute: async ({ command }: { command: string }, context) => {
      const r = await context.sandbox.run({ command: "sh", args: ["-c", command], timeoutMs: 60_000 });
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
    }
  });
  const result = await runAgent(
    {
      name: "Hosted coder",
      instructions: "You write and run small programs in a remote sandbox using the tools. Report the program's output exactly.",
      model: model.id,
      tools: [writeFile, runCommand, readFile]
    },
    CODING_PROMPT,
    { providers: [model], sandboxFactory: () => sandbox }
  );
  const ran = result.toolResults.find((call) => call.name === "run_command" && call.ok);
  const content = ran?.content as { stdout?: string } | undefined;
  return {
    finalText: typeof result.content === "string" ? result.content : JSON.stringify(result.content),
    toolLines: result.toolResults.map((call) => `${call.name} ${call.ok ? "ok" : `failed: ${call.error}`}`),
    commandStdout: (content?.stdout ?? "").trim()
  };
}
