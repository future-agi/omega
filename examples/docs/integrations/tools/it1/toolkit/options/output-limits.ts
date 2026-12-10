// FullAccessToolkitOptions: the size and time limits of the file and shell tools.
import {
  createFullAccessAgentToolkit,
  LocalSandbox,
  type Sandbox,
  type ToolExecutionContext
} from "@omega/core";

export async function main(root: string) {
  const { registry } = createFullAccessAgentToolkit({
    fullAccess: false,
    maxStdoutChars: 40, // (1)
    maxStderrChars: 25,
    maxOutputChars: 30, // (2)
    maxContentChars: 20, // (3)
    maxListEntries: 2, // (4)
    defaultTimeoutMs: 300, // (5)
    findFilesTimeoutMs: 1 // (6)
  });
  const sandbox: Sandbox = new LocalSandbox({ mode: "local", root });
  const context = { sandbox } as ToolExecutionContext;
  const call = (name: string, input: Record<string, unknown>) =>
    registry.get(name)!.execute(input as never, context) as Promise<Record<string, unknown>>;

  const script = "console.log('y'.repeat(1000)); console.error('e'.repeat(1000))";
  return {
    exec: await call("terminal_exec", { command: "node", args: ["-e", script] }),
    shell: await call("shell", { command: "printf 'z%.0s' $(seq 1000)" }),
    read: await call("file_read", { path: "notes/a.md" }),
    list: await call("file_list", { path: "notes" }),
    slow: await call("terminal_exec", { command: "sleep", args: ["2"] }),
    find: await call("find_files", { name: "*.md" })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.cwd()));
