// Find out what a command line would be refused for before you run it. inspectCommand runs every
// check run() makes, spawns nothing, and returns the refusal run() would throw.
import { LocalSandbox, type SandboxRunCommand } from "@omega/core";

export async function main(root: string, line = "ls && rm notes.txt") {
  const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["rm"] });
  const command: SandboxRunCommand = { command: "bash", args: ["-lc", line] };
  const { refusal } = await sandbox.inspectCommand(command); // (1)
  if (refusal !== undefined) return `refused: ${refusal}`;
  const result = await sandbox.run(command);
  return `ran: exit ${result.exitCode}`;
}
