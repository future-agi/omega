// FullAccessToolkitOptions: `cwd`, `loginShell`, `allowNetwork` and `terminalExecShellLines`
// shape how the shell tools run commands.
import {
  createFullAccessAgentToolkit,
  LocalSandbox,
  type Sandbox,
  type ToolExecutionContext
} from "@omega/core";

export async function main(root: string) {
  const { registry, tools } = createFullAccessAgentToolkit({
    fullAccess: false,
    cwd: "notes", // (1)
    loginShell: false, // (2)
    allowNetwork: false, // (3)
    terminalExecShellLines: "shell" // (4)
  });
  const sandbox: Sandbox = new LocalSandbox({ mode: "local", root });
  const context = { sandbox } as ToolExecutionContext;
  const call = (name: string, input: Record<string, unknown>) =>
    registry.get(name)!.execute(input as never, context) as Promise<Record<string, unknown>>;

  return {
    hasFetchUrl: tools.some((tool) => tool.name === "fetch_url"),
    shell: await call("shell", { command: "ls | wc -l" }),
    exec: await call("terminal_exec", { command: "ls notes | wc -l" })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.cwd()));
