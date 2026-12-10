import { createCodeInterpreterTool, type CodeInterpreterResult, type Sandbox, type ToolExecutionContext } from "@omega/core";

// The tool: code in, stdout, stderr and files out.
export function buildTool(sandbox: Sandbox) {
  return createCodeInterpreterTool({
    sandbox, // (1)
    languages: ["python"], // (2)
    timeoutMs: 10_000, // (3)
    approval: { mode: "on-risk", reason: "Runs code in the workspace." } // (4)
  });
}

/** One call, as the runtime makes it after approval. */
export async function main() {
  const sandbox = fakeSandbox();
  const tool = buildTool(sandbox);
  const result = (await tool.execute({ code: "print(sum([1, 2, 3]))" }, { sandbox } as unknown as ToolExecutionContext)) as unknown as CodeInterpreterResult;
  // Each call saves into a new run-<random id> folder, so print file names rather than full paths.
  const files = result.artifacts.map((file) => ({ name: file.path.slice(file.path.lastIndexOf("/") + 1), bytes: file.bytes }));
  console.log(JSON.stringify({ ...result, artifacts: files }));
  return result;
}

/** A stand-in sandbox: it starts no process. `run` pretends to be Python and saves one file. */
export function fakeSandbox(): Sandbox {
  const files = new Map<string, string>();
  return {
    mode: "local",
    async run(command) {
      const dir = command.env?.CODE_INTERPRETER_OUTPUT_DIR ?? ".";
      files.set(`${dir}/total.txt`, "6\n");
      return { exitCode: 0, stdout: "6\n", stderr: "", timedOut: false };
    },
    async readFile(path) { return files.get(path) ?? ""; },
    async writeFile(path, content) { files.set(path, content); },
    async listFiles(path) {
      return [...files.keys()].filter((key) => key.startsWith(`${path}/`)).map((key) => key.slice(path.length + 1));
    }
  };
}

if (process.argv[1] === import.meta.filename) await main();
